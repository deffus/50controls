import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { Writable } from 'node:stream';
import readline from 'node:readline';
import { passwordSchema } from '../lib/user-validation';

export interface ParsedArgs {
  email?: string;
  help: boolean;
}

export function parseArgs(argv: string[]): ParsedArgs {
  let email: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--email' || arg === '-e') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing value for ${arg}`);
      }
      email = next.trim();
      i++;
    } else if (arg.startsWith('--email=')) {
      const value = arg.slice('--email='.length).trim();
      if (!value) {
        throw new Error('Missing value for --email');
      }
      email = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { email, help };
}

function printUsage() {
  console.log(
    [
      'Usage: yarn reset-admin-password [--email <admin-email>]',
      '',
      'Options:',
      '  -e, --email <email>  Email of the ADMIN account to reset (required if multiple admins exist)',
      '  -h, --help           Show this help message',
      '',
      'Password input:',
      '  - Interactive TTY: prompts with hidden input and confirmation',
      '  - Non-interactive: reads ADMIN_RESET_PASSWORD env var or a single line from stdin',
    ].join('\n')
  );
}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let muted = false;
    let settled = false;
    const mutableStdout = new Writable({
      write(chunk, encoding, callback) {
        if (!muted) process.stdout.write(chunk, encoding);
        callback();
      },
    });

    const rl = readline.createInterface({
      input: process.stdin,
      output: mutableStdout,
      terminal: true,
    });

    rl.question(question, (answer: string) => {
      muted = false;
      settled = true;
      process.stdout.write('\n');
      rl.close();
      resolve(answer);
    });
    muted = true;

    rl.on('SIGINT', () => {
      muted = false;
      if (!settled) {
        settled = true;
        process.stdout.write('\n');
        rl.close();
        reject(new Error('Aborted.'));
      }
    });

    rl.on('close', () => {
      muted = false;
      if (!settled) {
        settled = true;
        process.stdout.write('\n');
        reject(new Error('Aborted.'));
      }
    });
  });
}

function readLineFromStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      data += chunk;
    });
    process.stdin.on('end', () => {
      const firstLine = data.split(/\r?\n/)[0] ?? '';
      resolve(firstLine);
    });
    process.stdin.on('error', reject);
  });
}

async function resolvePassword(): Promise<string> {
  if (typeof process.env.ADMIN_RESET_PASSWORD === 'string' && process.env.ADMIN_RESET_PASSWORD.length > 0) {
    return process.env.ADMIN_RESET_PASSWORD;
  }

  if (!process.stdin.isTTY) {
    const piped = await readLineFromStdin();
    if (!piped) {
      throw new Error('No password provided on stdin or via ADMIN_RESET_PASSWORD.');
    }
    return piped;
  }

  const first = await promptHidden('New admin password (min 12 chars): ');
  const second = await promptHidden('Confirm new admin password: ');
  if (first !== second) {
    throw new Error('Passwords do not match.');
  }
  return first;
}

async function resolveAdminTarget(prisma: PrismaClient, email?: string) {
  if (email) {
    const user = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true, email: true, role: true },
    });
    if (!user) {
      throw new Error(`No user found with email: ${email}`);
    }
    if (user.role !== 'ADMIN') {
      throw new Error(`Refusing to reset password: ${user.email} has role ${user.role}, not ADMIN.`);
    }
    return user;
  }

  const admins = await prisma.user.findMany({
    where: { role: 'ADMIN' },
    select: { id: true, email: true },
    orderBy: { createdAt: 'asc' },
  });

  if (admins.length === 0) {
    throw new Error('No ADMIN users found in the database.');
  }
  if (admins.length > 1) {
    const list = admins.map(a => `  - ${a.email}`).join('\n');
    throw new Error(`Multiple ADMIN users found. Re-run with --email <email>:\n${list}`);
  }

  return admins[0];
}

async function main() {
  const { email, help } = parseArgs(process.argv.slice(2));
  if (help) {
    printUsage();
    return;
  }

  const prisma = new PrismaClient();
  try {
    const target = await resolveAdminTarget(prisma, email);
    console.log(`Target ADMIN account: ${target.email}`);

    const rawPassword = await resolvePassword();
    const parsed = passwordSchema.safeParse(rawPassword);
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? 'Invalid password.');
    }

    const passwordHash = await bcrypt.hash(parsed.data, 12);
    await prisma.user.update({
      where: { id: target.id },
      data: { password: passwordHash },
    });

    console.log(`Password updated for ${target.email}. Existing sessions for this account have been invalidated.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Admin password reset failed.');
    process.exitCode = 1;
  });
}
