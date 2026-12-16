#!/usr/bin/env node
// PostToolUse and PostToolUseFailure hook for Bash, PowerShell and T3 Code's merge tool: frees the merge
// lock the call took, merged or not. Claude Code fires the second for a call that fails, so a failed merge
// needs both. A call that moved to the background may still be merging and keeps its lock.
import fs from 'node:fs';
import { mergeLock } from './lib/merge-lock.mjs';

const { tool_use_id: call, tool_response: response } = JSON.parse(fs.readFileSync(0, 'utf8'));
if (!response?.backgroundTaskId) mergeLock().releaseCall(call);
