import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readUsageReport } from "./persistence";
import { usagePeriod } from "./usage";

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 2)
      throw new Error("Usage: bun factory/usage-report.ts START END");
    const period = usagePeriod(args[0], args[1]);
    const gitDirectory = execFileSync(
      "git",
      ["rev-parse", "--absolute-git-dir"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    process.stdout.write(
      `${JSON.stringify(readUsageReport(join(gitDirectory, "factory"), period), null, 2)}\n`,
    );
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Usage report failed"}\n`,
    );
    process.exitCode = 1;
  }
}
