import { writeFileSync } from "node:fs";
import process from "node:process";

writeFileSync(process.env.PID_FILE, String(process.pid));
process.stdin.resume();
setInterval(() => {}, 1 << 30);
