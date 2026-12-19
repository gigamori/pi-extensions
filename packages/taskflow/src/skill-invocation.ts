/**
 * skill-invocation: turns a typed `/progress ...` or `/pj-rules ...` line
 * (also `/skill:progress`, `/skill:pj-rules`) that names a project with `pj:`
 * into the `/skill:<name> ...` form the host expands, and tells handlers.ts
 * which project to hand to session_init.py for that turn.
 *
 * The project may come before the command (`pj:<project> [mode:..] [role:..]
 * /progress ...`) or inside its arguments (`/progress check pj:<project>`).
 * Inside the arguments a `pj:` counts only as a whole whitespace-delimited
 * token starting within the first 500 characters of the text (session_init.py's
 * own window). As in session_init.py, a backtick code region does not hide it.
 * A discovery `pj:?`, or two different values, rewrite nothing; the same value
 * twice counts once.
 *
 * The host expands a skill only when the text starts with `/skill:`, and
 * session_init.py reads `pj:` only from the first 500 characters of the
 * prompt, which the expanded skill body pushes the arguments out of. So the
 * project is removed here and handlers.ts puts it back in front of the hook's
 * own prompt (never the model's) for that one turn.
 *
 * `mode:` and `role:` tokens stay in the arguments: role-mode reads them from
 * the rewritten text.
 */

const SKILLS = "progress|pj-rules";
const PREFIX_TOKEN = /^(pj|mode|role):(\S+)(?:\s+|$)/;
const COMMAND = new RegExp(`^/(?:skill:)?(${SKILLS})(?=\\s|$)`);
const ARG_PROJECT_TOKEN = /(?<!\S)pj:([\w-]+|\?)(?!\S)/g;
const HORIZONTAL_SPACE_BEFORE = /[^\S\r\n]*$/;

/** Same value as session_init.py's PJ_PARSE_WINDOW. */
const PJ_PARSE_WINDOW = 500;

export interface SkillInvocation {
	text: string;
	project: string;
	skill: string;
}

interface ArgumentProject {
	value: string;
	start: number;
	end: number;
}

/** `pj:` tokens in `args` that start inside the window. `base` is the offset of `args` in the trimmed input. */
function argumentProjects(args: string, base: number): ArgumentProject[] {
	const found: ArgumentProject[] = [];
	for (const match of args.matchAll(ARG_PROJECT_TOKEN)) {
		const start = match.index;
		if (base + start >= PJ_PARSE_WINDOW) {
			continue;
		}
		found.push({ value: match[1], start, end: start + match[0].length });
	}
	return found;
}

export function rewriteProjectSkillInput(text: string): SkillInvocation | undefined {
	const trimmed = text.trimStart();
	let rest = trimmed;
	const projects: string[] = [];
	const carried: string[] = [];
	for (let match = PREFIX_TOKEN.exec(rest); match; match = PREFIX_TOKEN.exec(rest)) {
		if (match[1] === "pj") {
			projects.push(match[2]);
		} else {
			carried.push(`${match[1]}:${match[2]}`);
		}
		rest = rest.slice(match[0].length);
	}
	const command = COMMAND.exec(rest);
	if (!command) {
		return undefined;
	}
	let args = rest.slice(command[0].length);
	const inArgs = argumentProjects(args, trimmed.length - args.length);
	projects.push(...inArgs.map((found) => found.value));
	const distinct = new Set(projects);
	if (distinct.size !== 1 || distinct.has("?")) {
		return undefined;
	}
	for (const found of inArgs.reverse()) {
		const before = args.slice(0, found.start).replace(HORIZONTAL_SPACE_BEFORE, "");
		args = before + args.slice(found.end);
	}
	const skill = command[1];
	return {
		text: [`/skill:${skill}`, args.trim(), ...carried].filter((part) => part !== "").join(" "),
		project: [...distinct][0],
		skill,
	};
}

/** True when the prompt is the host-expanded block of `skill` or its unexpanded `/skill:` command. */
export function promptInvokesSkill(prompt: string, skill: string): boolean {
	if (prompt.startsWith(`<skill name="${skill}"`)) {
		return true;
	}
	const command = `/skill:${skill}`;
	if (!prompt.startsWith(command)) {
		return false;
	}
	const next = prompt.charAt(command.length);
	return next === "" || /\s/.test(next);
}
