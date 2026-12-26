import { inflateRawSync } from 'node:zlib';
import { z } from 'zod';
import { getPlexClient } from '../plex-client.js';
import { createResponse, createErrorResponse } from '../utils.js';
import type { ToolResponse } from '../types.js';

const LEVELS = ['verbose', 'debug', 'info', 'warn', 'error'] as const;
// Plex starts a new log on restart or when one fills up, so the previous file is read too.
const LOG_FILES = ['Plex Media Server.1.log', 'Plex Media Server.log'];
const MAX_LINE_LENGTH = 1000;

// Schemas
export const getServerLogsSchema = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .default(100)
    .describe('Maximum number of lines to return'),
  level: z
    .enum(LEVELS)
    .optional()
    .describe('Only return lines at this level or more serious'),
  text: z
    .string()
    .optional()
    .describe('Only return lines containing this text (ignores case)'),
});

// Reads the zip's file list, then unpacks only the files asked for.
// shortcut: no zip64 support, add a zip library if Plex ever sends logs over 4 GB.
function readZip(zip: Buffer, wanted: string[]): Map<string, string> {
  const files = new Map<string, string>();
  const names: string[] = [];
  try {
    const end = zip.lastIndexOf('PK\x05\x06', undefined, 'latin1');
    let pos = zip.readUInt32LE(end + 16);
    for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
      const method = zip.readUInt16LE(pos + 10);
      const size = zip.readUInt32LE(pos + 20);
      const nameLength = zip.readUInt16LE(pos + 28);
      const local = zip.readUInt32LE(pos + 42);
      const path = zip.toString('utf8', pos + 46, pos + 46 + nameLength);
      const name = path.split(/[\\/]/).pop() as string;
      names.push(path);
      if (wanted.includes(name)) {
        const start =
          local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
        const data = zip.subarray(start, start + size);
        files.set(name, (method === 0 ? data : inflateRawSync(data)).toString('utf8'));
      }
      pos += 46 + nameLength + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
    }
  } catch {
    throw new Error('The log download from Plex was not a readable zip file');
  }
  if (files.size === 0) {
    throw new Error(
      `No Plex Media Server log in the download. Files found: ${names.join(', ') || 'none'}`
    );
  }
  return files;
}

// Matches token=x, token: "x", token => x and the URL-encoded token%3Dx.
const SECRET =
  /((?:token|password|secret|api_?key)(?:\\?["']|%22)?\s*(?:=>|[=:]|%(?:25)*3[AD])\s*(?:\\?["']|%22)?|bearer\s+)(?:(?!%(?:25)*26)[^\s"'\\&,;<>)\]}])+/gi;

function hideSecrets(line: string): string {
  const token = process.env.PLEX_TOKEN;
  const cleaned = line.replace(SECRET, '$1[hidden]');
  return token ? cleaned.replaceAll(token, '[hidden]') : cleaned;
}

function levelOf(line: string): number {
  const match = line.match(/\] (VERBOSE|DEBUG|INFO|WARN|ERROR) - /);
  return match ? LEVELS.indexOf(match[1].toLowerCase() as (typeof LEVELS)[number]) : -1;
}

// Tool implementations
export async function getServerLogs(
  args: z.input<typeof getServerLogsSchema>
): Promise<ToolResponse> {
  try {
    const { limit, level, text } = getServerLogsSchema.parse(args);
    const files = readZip(await getPlexClient().downloadLogs(), LOG_FILES);

    let lines = LOG_FILES.flatMap((name) => (files.get(name) ?? '').split(/\r?\n/))
      .filter((line) => line.trim() !== '')
      .map(hideSecrets);
    if (level) {
      lines = lines.filter((line) => levelOf(line) >= LEVELS.indexOf(level));
    }
    if (text) {
      lines = lines.filter((line) => line.toLowerCase().includes(text.toLowerCase()));
    }

    const recent = lines
      .slice(-limit)
      .map((line) =>
        line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}… [cut]` : line
      );
    return createResponse({
      message: `Showing the newest ${recent.length} of ${lines.length} matching log line(s), oldest first`,
      lines: recent,
    });
  } catch (error) {
    return createErrorResponse(error);
  }
}

// Tool definitions for MCP
export const logTools = [
  {
    name: 'get_server_logs',
    description:
      'Read recent lines from the Plex Media Server log, optionally filtered by level or text. Read-only. Tokens are hidden, but lines can still contain usernames, IP addresses and file paths.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        limit: {
          type: 'number',
          description: 'Maximum number of lines to return (default: 100, max: 500)',
        },
        level: {
          type: 'string',
          enum: [...LEVELS],
          description:
            'Only return lines at this level or more serious, e.g. "warn" returns warnings and errors',
        },
        text: {
          type: 'string',
          description: 'Only return lines containing this text (ignores case)',
        },
      },
      required: [],
    },
    handler: getServerLogs,
  },
];
