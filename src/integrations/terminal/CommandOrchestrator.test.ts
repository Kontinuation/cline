import assert from "node:assert/strict"
import { COMMAND_CANCEL_TOKEN } from "@shared/ExtensionMessage"
import { EventEmitter } from "events"
import { describe, it } from "mocha"
import { orchestrateCommandExecution } from "./CommandOrchestrator"
import type {
	AskResponse,
	CommandExecutorCallbacks,
	ITerminalManager,
	ITerminalProcess,
	OrchestrationResult,
	TerminalCompletionDetails,
	TerminalProcessEvents,
	TerminalProcessResultPromise,
} from "./types"

class FakeTerminalProcess extends EventEmitter<TerminalProcessEvents> implements ITerminalProcess {
	isHot = false
	private readonly promise: Promise<void>
	private resolvePromise!: () => void
	private rejectPromise!: (error: Error) => void
	continued = false

	constructor() {
		super()
		this.promise = new Promise<void>((resolve, reject) => {
			this.resolvePromise = resolve
			this.rejectPromise = reject
		})
	}

	continue(): void {
		this.continued = true
		this.emit("continue")
		this.resolvePromise()
	}

	getUnretrievedOutput(): string {
		return ""
	}

	getCompletionDetails(): TerminalCompletionDetails {
		return {}
	}

	complete(details?: TerminalCompletionDetails): void {
		this.emit("completed", details)
		this.emit("continue")
		this.resolvePromise()
	}

	fail(error: Error): void {
		this.emit("error", error)
		this.rejectPromise(error)
	}

	asResultPromise(): TerminalProcessResultPromise {
		const processWithPromise = this as unknown as FakeTerminalProcess & Partial<TerminalProcessResultPromise>
		processWithPromise.then = this.promise.then.bind(this.promise)
		processWithPromise.catch = this.promise.catch.bind(this.promise)
		processWithPromise.finally = this.promise.finally.bind(this.promise)
		return processWithPromise as TerminalProcessResultPromise
	}
}

function createCallbacks(overrides?: {
	ask?: (type: string, text?: string, partial?: boolean) => Promise<AskResponse>
	say?: (type: string, text?: string, images?: string[], files?: string[], partial?: boolean) => Promise<number | undefined>
	updateBackgroundCommandState?: (running: boolean) => void
	updateClineMessage?: (index: number, updates: { commandCompleted?: boolean; text?: string }) => Promise<void>
	getClineMessages?: () => Array<{ ask?: string; say?: string; text?: string }>
	addToUserMessageContent?: (content: { type: string; text: string }) => void
}): CommandExecutorCallbacks {
	return {
		say: overrides?.say || (async () => undefined),
		ask: overrides?.ask || (async () => ({ response: "messageResponse" })),
		updateBackgroundCommandState: overrides?.updateBackgroundCommandState || (() => {}),
		updateClineMessage: overrides?.updateClineMessage || (async () => {}),
		getClineMessages: overrides?.getClineMessages || (() => []),
		addToUserMessageContent: overrides?.addToUserMessageContent || (() => {}),
	}
}

function createTerminalManager(): ITerminalManager {
	return {
		processOutput: (outputLines: string[]) => outputLines.join("\n"),
	} as ITerminalManager
}

describe("CommandOrchestrator exit status messaging", () => {
	it("reports non-zero exit codes as command failures", async () => {
		const process = new FakeTerminalProcess()
		const orchestrationPromise = orchestrateCommandExecution(
			process.asResultPromise(),
			createTerminalManager(),
			createCallbacks(),
			{ command: "false" },
		)

		process.complete({ exitCode: 2, signal: null })
		const result: OrchestrationResult = await orchestrationPromise

		assert.equal(result.completed, true)
		assert.equal(result.exitCode, 2)
		assert.match(result.result as string, /^Command failed with exit code 2\./)
	})

	it("reports successful command completion with explicit exit code", async () => {
		const process = new FakeTerminalProcess()
		const orchestrationPromise = orchestrateCommandExecution(
			process.asResultPromise(),
			createTerminalManager(),
			createCallbacks(),
			{ command: "echo ok" },
		)

		process.complete({ exitCode: 0, signal: null })
		const result: OrchestrationResult = await orchestrationPromise

		assert.equal(result.completed, true)
		assert.equal(result.exitCode, 0)
		assert.match(result.result as string, /^Command executed successfully \(exit code 0\)\./)
	})

	it("transitions timed-out commands to background tracking with a log file", async () => {
		const process = new FakeTerminalProcess()
		const sayMessages: string[] = []

		const orchestrationPromise = orchestrateCommandExecution(
			process.asResultPromise(),
			createTerminalManager(),
			createCallbacks({
				say: async (_type, text) => {
					if (text) {
						sayMessages.push(text)
					}
					return undefined
				},
			}),
			{
				command: "sleep 5",
				timeoutSeconds: 0.01,
				onProceedWhileRunning: () => ({ logFilePath: "/tmp/background.log" }),
			},
		)

		const result = await orchestrationPromise

		assert.equal(result.completed, false)
		assert.equal(process.continued, true)
		assert.match(result.result as string, /Command timed out after 0.01 seconds\. Running in background\./)
		assert.match(result.result as string, /Log file: \/tmp\/background\.log/)
		assert.ok(sayMessages.some((message) => message.includes("/tmp/background.log")))
	})

	it("returns a cancelled result when the user cancels from command output", async () => {
		const process = new FakeTerminalProcess()
		const sayMessages: string[] = []

		const orchestrationPromise = orchestrateCommandExecution(
			process.asResultPromise(),
			createTerminalManager(),
			createCallbacks({
				ask: async () => ({ response: "noButtonClicked", text: COMMAND_CANCEL_TOKEN }),
				say: async (_type, text) => {
					if (text) {
						sayMessages.push(text)
					}
					return undefined
				},
			}),
			{ command: "long-running" },
		)

		for (let i = 0; i < 20; i++) {
			process.emit("line", `line ${i}`)
		}

		const result = await orchestrationPromise

		assert.equal(result.userRejected, true)
		assert.equal(result.completed, false)
		assert.equal(process.continued, true)
		assert.match(result.result as string, /Command cancelled\./)
		assert.ok(sayMessages.includes("Command cancelled"))
	})
})
