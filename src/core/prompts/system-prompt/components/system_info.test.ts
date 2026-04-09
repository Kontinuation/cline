import assert from "node:assert/strict"
import { afterEach, describe, it } from "mocha"
import { getSystemEnv } from "./system_info"

describe("system_info shell reporting", () => {
	const originalShell = process.env.SHELL
	const originalComspec = process.env.COMSPEC

	afterEach(() => {
		if (originalShell === undefined) {
			delete process.env.SHELL
		} else {
			process.env.SHELL = originalShell
		}

		if (originalComspec === undefined) {
			delete process.env.COMSPEC
		} else {
			process.env.COMSPEC = originalComspec
		}
	})

	it("uses /bin/bash when SHELL is unset on non-Windows platforms", async function () {
		if (process.platform === "win32") {
			this.skip()
		}

		delete process.env.SHELL
		const env = await getSystemEnv({ cwd: "/tmp", ide: "TestIde", isTesting: false } as any)
		assert.equal(env.shell, "/bin/bash")
	})
})
