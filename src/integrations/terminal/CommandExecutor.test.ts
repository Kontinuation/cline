import assert from "node:assert/strict"
import { afterEach, describe, it } from "mocha"
import { CommandExecutor } from "./CommandExecutor"
import { StandaloneTerminalManager } from "./standalone/StandaloneTerminalManager"

describe("CommandExecutor", () => {
	afterEach(() => {
		delete (StandaloneTerminalManager.prototype as any).setTerminalReuseEnabled
		delete (StandaloneTerminalManager.prototype as any).setTerminalOutputLineLimit
	})

	it("copies terminal output line limit even when terminal reuse setting is absent on fallback managers", () => {
		const originalSetTerminalReuseEnabled = StandaloneTerminalManager.prototype.setTerminalReuseEnabled
		const originalSetTerminalOutputLineLimit = StandaloneTerminalManager.prototype.setTerminalOutputLineLimit

		const observed: { reuse?: boolean; limit?: number } = {}

		;(StandaloneTerminalManager.prototype as any).setTerminalReuseEnabled = function (enabled: boolean) {
			observed.reuse = enabled
			return originalSetTerminalReuseEnabled.call(this, enabled)
		}
		;(StandaloneTerminalManager.prototype as any).setTerminalOutputLineLimit = function (limit: number) {
			observed.limit = limit
			return originalSetTerminalOutputLineLimit.call(this, limit)
		}

		new CommandExecutor(
			{
				cwd: "/tmp",
				taskId: "task-1",
				ulid: "ulid-1",
				terminalManager: {
					terminalOutputLineLimit: 1234,
				} as any,
			},
			{
				say: async () => undefined,
				ask: async () => ({ response: "messageResponse" }),
				updateBackgroundCommandState: () => {},
				updateClineMessage: async () => {},
				getClineMessages: () => [],
				addToUserMessageContent: () => {},
			},
		)

		assert.equal(observed.reuse, undefined)
		assert.equal(observed.limit, 1234)
	})
})
