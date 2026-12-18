#!/usr/bin/env node
import { main } from "../dist/cli.js";

const code = main(process.argv.slice(2));
process.exitCode = code;
