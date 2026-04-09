import axios, { AxiosRequestConfig, AxiosResponse } from "axios"
import { Controller } from "@/core/controller"
import { ClineAccountService } from "@/services/account/ClineAccountService"
import { buildBasicClineHeaders } from "@/services/EnvUtils"
import { getAxiosSettings } from "@/shared/net"
import { Logger } from "@/shared/services/Logger"
import { ConfiguredAPIKeys } from "@/shared/storage/state-keys"
import { ClineEnv } from "../../../config"
import { AuthService } from "../../../services/auth/AuthService"
import { CLINE_API_ENDPOINT } from "../../../shared/cline/api"
import { APIKeySchema, type APIKeySettings, RemoteConfig, RemoteConfigSchema } from "../../../shared/remote-config/schema"
import { deleteRemoteConfigFromCache, readRemoteConfigFromCache, writeRemoteConfigToCache } from "../disk"
import { applyRemoteConfig, clearRemoteConfig, isRemoteConfigEnabled } from "./utils"

function parseApiKeys(value: string): APIKeySettings {
	try {
		if (!value) {
			return {}
		}
		return APIKeySchema.parse(JSON.parse(value))
	} catch (err) {
		Logger.error(`Failed to parse providers api keys`, err)
		return {}
	}
}

async function makeAuthenticatedRequest<T>(endpoint: string, organizationId: string): Promise<T> {
	const authService = AuthService.getInstance()

	const authToken = await authService.getAuthToken()
	if (!authToken) {
		throw new Error("No Cline account auth token found")
	}

	const apiEndpoint = endpoint.replace("{id}", organizationId)
	const url = new URL(apiEndpoint, ClineEnv.config().apiBaseUrl).toString()

	const requestConfig: AxiosRequestConfig = {
		headers: {
			Authorization: `Bearer ${authToken}`,
			"Content-Type": "application/json",
			...(await buildBasicClineHeaders()),
		},
		...getAxiosSettings(),
	}

	const response: AxiosResponse<{
		data?: T
		error: string
		success: boolean
	}> = await axios.request({
		url,
		method: "GET",
		...requestConfig,
	})

	const status = response.status
	if (status < 200 || status >= 300) {
		throw new Error(`Request to ${apiEndpoint} failed with status ${status}`)
	}

	if (!response.data || !response.data.success) {
		throw new Error(`API error: ${response.data?.error || "Unknown error"}`)
	}

	const data = response.data.data
	if (!data) {
		throw new Error(`No data returned from ${apiEndpoint}`)
	}

	return data
}

async function fetchRemoteConfigForOrganization(organizationId: string): Promise<RemoteConfig | undefined> {
	try {
		const configData = await makeAuthenticatedRequest<{ value: string; enabled: boolean }>(
			CLINE_API_ENDPOINT.REMOTE_CONFIG,
			organizationId,
		)

		if (!configData.enabled) {
			await deleteRemoteConfigFromCache(organizationId)
			return undefined
		}

		const parsedConfig = JSON.parse(configData.value)

		const validatedConfig = RemoteConfigSchema.parse(parsedConfig)

		return validatedConfig
	} catch (error) {
		Logger.error(`Failed to fetch remote config for organization ${organizationId}:`, error)

		const cachedConfig = await readRemoteConfigFromCache(organizationId)
		if (cachedConfig) {
			try {
				const validatedCachedConfig = RemoteConfigSchema.parse(cachedConfig)
				return validatedCachedConfig
			} catch (validationError) {
				Logger.error(`Cached config validation failed for organization ${organizationId}:`, validationError)
			}
		}

		return undefined
	}
}

async function fetchApiKeysForOrganization(organizationId: string): Promise<APIKeySettings> {
	try {
		const response = await makeAuthenticatedRequest<{ providerApiKeys: string }>(CLINE_API_ENDPOINT.API_KEYS, organizationId)

		return parseApiKeys(response?.providerApiKeys)
	} catch (error) {
		Logger.error(`Failed to fetch API keys for organization ${organizationId}:`, error)
		return {}
	}
}

// Prevents duplicate "fetch → switch → re-fetch" churn while allowing retries after failure.
let _switchInFlight:
	| {
			organizationId: string
			promise: Promise<void>
	  }
	| undefined

export async function discoverRemoteConfigOrg(): Promise<{ organizationId: string } | undefined> {
	const accountService = ClineAccountService.getInstance()

	const discovery = await accountService.fetchUserRemoteConfig()
	if (!discovery || !discovery.enabled) {
		return undefined
	}

	if (isRemoteConfigEnabled(discovery.organizationId)) {
		return { organizationId: discovery.organizationId }
	}

	if (discovery.organizations) {
		for (const org of discovery.organizations) {
			if (org.organizationId === discovery.organizationId) {
				continue // already checked above
			}
			if (isRemoteConfigEnabled(org.organizationId)) {
				return { organizationId: org.organizationId }
			}
		}
	}

	return undefined
}

// Flow: discover target org → switch if needed → re-enter once → resolve config.
async function ensureUserInOrgWithRemoteConfig(controller: Controller, hasReentered = false): Promise<RemoteConfig | undefined> {
	const authService = AuthService.getInstance()

	try {
		const discovered = await discoverRemoteConfigOrg()

		if (!discovered) {
			clearRemoteConfig()
			controller.postStateToWebview()
			return undefined
		}

		const { organizationId } = discovered
		const currentActiveOrgId = authService.getActiveOrganizationId()
		if (currentActiveOrgId !== organizationId) {
			if (hasReentered) {
				Logger.warn("Remote config: org mismatch persisted after account switch, skipping config resolution")
				clearRemoteConfig()
				controller.postStateToWebview()
				return undefined
			}

			if (_switchInFlight?.organizationId === organizationId) {
				await _switchInFlight.promise
			} else {
				const switchPromise = controller.accountService.switchAccount(organizationId)
				_switchInFlight = {
					organizationId,
					promise: switchPromise,
				}
				try {
					await switchPromise
				} finally {
					if (_switchInFlight?.promise === switchPromise) {
						_switchInFlight = undefined
					}
				}
			}

			return ensureUserInOrgWithRemoteConfig(controller, true)
		}

		const remoteConfig = await fetchRemoteConfigForOrganization(organizationId)

		if (!remoteConfig) {
			clearRemoteConfig()
			controller.postStateToWebview()
			return undefined
		}

		const configuredApiKeys: ConfiguredAPIKeys = {}
		const hasConfiguredProviders = remoteConfig.providerSettings && Object.keys(remoteConfig.providerSettings).length > 0
		if (hasConfiguredProviders) {
			const apiKeys = await fetchApiKeysForOrganization(organizationId)
			if (remoteConfig.providerSettings?.LiteLLM) {
				if (apiKeys.litellm) {
					configuredApiKeys["litellm"] = true
					controller.stateManager.setSecret("remoteLiteLlmApiKey", apiKeys.litellm)
				} else {
					controller.stateManager.setSecret("remoteLiteLlmApiKey", undefined)
				}
			} else {
				controller.stateManager.setSecret("remoteLiteLlmApiKey", undefined)
			}
		} else {
			controller.stateManager.setSecret("remoteLiteLlmApiKey", undefined)
		}

		// Re-check isRemoteConfigEnabled — user may have toggled opt-out mid-flight.
		await writeRemoteConfigToCache(organizationId, remoteConfig)
		if (isRemoteConfigEnabled(organizationId)) {
			await applyRemoteConfig(remoteConfig, configuredApiKeys, controller.mcpHub)
		} else {
			clearRemoteConfig()
		}
		controller.postStateToWebview()

		return remoteConfig
	} catch (error) {
		Logger.error("Failed to ensure user in organization with remote config:", error)
		return undefined
	}
}

export async function fetchRemoteConfig(controller: Controller) {
	try {
		await ensureUserInOrgWithRemoteConfig(controller)
	} catch (error) {
		Logger.error("Failed to fetch remote config", error)
	}
}
