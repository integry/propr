import { writeFileSync } from "node:fs";
import { cliProgram } from "../src/index.js";
import { renderSlackCliCommandShapes } from "../src/slackCommandShapes.js";

writeFileSync(new URL("../../plugins/slack/cliCommandShapes.ts", import.meta.url), renderSlackCliCommandShapes(cliProgram));
