import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

// 未能完整获取进程列表时不能推断宿主已退出。其他库仍打开也保守暂停。
export async function hostClosed(): Promise<boolean> {
	try {
		if (process.platform === "win32") {
			if (!process.env.SystemRoot) return false;
			const file = join(process.env.SystemRoot, "System32", "tasklist.exe");
			const { stdout } = await promisify(execFile)(file, ["/FO", "CSV", "/NH"], { windowsHide: true, timeout: 4000 });
			return stdout.includes('","' + process.pid + '","') && !/^"obsidian\.exe",/im.test(stdout);
		}
		const { stdout } = await promisify(execFile)("/bin/ps", ["-A", "-o", "pid=,comm="], { timeout: 4000 });
		return stdout.split("\n").some(line => Number.parseInt(line, 10) === process.pid) &&
			!/\bobsidian\b/i.test(stdout);
	} catch {
		return false;
	}
}
