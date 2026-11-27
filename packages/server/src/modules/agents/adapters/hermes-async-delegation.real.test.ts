/**
 * Background delegation with **the real Hermes** (decision §56 note; the owner's hub,
 * 2026-11-27): a top-level `delegate_task` always runs in the background over the TUI gateway
 * (`tools/delegate_tool.py` `_model_background_value`), the model gives a one-line status and
 * ends its turn, and Hermes delivers the child's result later in a turn of its own. The run that
 * asked must end with that delivered answer, and the next run must get its own.
 *
 * The image's own `python -m tui_gateway.entry` against a scripted OpenAI-compatible model on
 * this machine; no key, no network beyond the loopback. Name the image to run it:
 *
 *   COREHUB_HERMES_IMAGE=ghcr.io/twuijri/core-hub:1.1.10 pnpm --filter @corehub/server exec \
 *     vitest run --project unit src/modules/agents/adapters/hermes-async-delegation.real.test.ts
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HermesTuiSession, stdioTuiChannel, type TuiChannel } from './hermes-tui.js';
import type { SubagentSignal } from './subagents.js';
import type { AgentEvent } from './types.js';

const image = process.env.COREHUB_HERMES_IMAGE;
const GOAL = 'CHILD-GOAL: say the word ready';

type Msg = { role: string; content: unknown };

/**
 * The model. Parent, first: delegate. Parent, after the dispatch result: a one-line status (the
 * interim note). Child: "ready". The turn Hermes starts with the `[ASYNC DELEGATION …]` result:
 * the final answer. A later question: its own answer.
 */
function scriptedModel(seen: string[]): http.Server {
  return http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const body = raw
        ? (JSON.parse(raw) as {
            messages?: Msg[];
            stream?: boolean;
            tools?: Array<{ function?: { name?: string } }>;
          })
        : {};
      const messages = body.messages ?? [];
      const last = messages[messages.length - 1];
      const lastText = JSON.stringify(last?.content ?? '');
      const all = JSON.stringify(messages);
      const offersDelegate = (body.tools ?? []).some((t) => t.function?.name === 'delegate_task');
      let content: string | null = null;
      let toolCall: Record<string, unknown> | null = null;
      if (all.includes('CHILD-GOAL') && !offersDelegate) {
        seen.push('child');
        content = 'ready';
      } else if (last?.role === 'user' && lastText.includes('ASYNC DELEGATION')) {
        seen.push('delivery');
        content = 'FINAL: the child said ready';
      } else if (last?.role === 'user' && lastText.includes('second question')) {
        seen.push('second');
        content = 'SECOND ANSWER';
      } else if (last?.role === 'tool') {
        seen.push('interim');
        content = 'INTERIM: working on it';
      } else if (last?.role === 'user' && lastText.includes('please delegate') && offersDelegate) {
        seen.push('delegate');
        toolCall = {
          id: 'call_d1',
          type: 'function',
          function: {
            name: 'delegate_task',
            arguments: JSON.stringify({ tasks: [{ goal: GOAL }] }),
          },
        };
      } else {
        seen.push('other');
        content = 'ok';
      }
      const finish = toolCall ? 'tool_calls' : 'stop';
      const usage = { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 };
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = toolCall
          ? { role: 'assistant', tool_calls: [{ index: 0, ...toolCall }] }
          : { role: 'assistant', content };
        const chunk = (d: unknown, f: string | null, u?: unknown) =>
          `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'fake-1', choices: [{ index: 0, delta: d, finish_reason: f }], ...(u ? { usage: u } : {}) })}\n\n`;
        res.write(chunk(delta, null));
        res.write(chunk({}, finish, usage));
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          created: 0,
          model: 'fake-1',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content,
                ...(toolCall ? { tool_calls: [toolCall] } : {}),
              },
              finish_reason: finish,
            },
          ],
          usage,
        }),
      );
    });
  });
}

async function readRun(session: HermesTuiSession): Promise<{ events: AgentEvent[]; ms: number }> {
  const t0 = Date.now();
  const events: AgentEvent[] = [];
  for await (const event of session.stream()) {
    events.push(event);
    if (event.type === 'run.completed' || event.type === 'run.failed') break;
  }
  return { events, ms: Date.now() - t0 };
}

const words = (events: AgentEvent[]) =>
  events
    .filter((e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta')
    .map((e) => e.text)
    .join('');

describe.skipIf(!image)(
  'Hermes background delegation (real Hermes; set COREHUB_HERMES_IMAGE)',
  () => {
    let model: http.Server;
    let home: string;
    let channel: TuiChannel;
    const seen: string[] = [];

    beforeAll(async () => {
      model = scriptedModel(seen);
      await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
      const port = (model.address() as AddressInfo).port;
      home = mkdtempSync(path.join(tmpdir(), 'corehub-async-deleg-'));
      writeFileSync(
        path.join(home, 'config.yaml'),
        [
          'providers:',
          '  corehub-fake:',
          '    name: corehub-fake',
          `    base_url: http://host.docker.internal:${port}/v1`,
          '    key_env: COREHUB_FAKE_KEY',
          '    api_mode: chat_completions',
          'model:',
          '  default: fake-1',
          '  provider: corehub-fake',
          'auxiliary:',
          '  background_review:',
          '    enabled: false',
          '',
        ].join('\n'),
      );
      chmodSync(home, 0o777);
      channel = stdioTuiChannel({
        command: 'docker',
        args: [
          'run',
          '--rm',
          '-i',
          '--platform',
          'linux/amd64',
          '--add-host',
          'host.docker.internal:host-gateway',
          '-v',
          `${home}:/hh`,
          '-e',
          'HERMES_HOME=/hh',
          '-e',
          'COREHUB_FAKE_KEY=fake-key-000000000000',
          '--entrypoint',
          '/opt/hermes/.venv/bin/python',
          image!,
          '-m',
          'tui_gateway.entry',
        ],
        env: process.env,
        readyTimeoutMs: 300_000,
      });
    }, 400_000);

    afterAll(async () => {
      await channel?.close();
      model?.close();
      try {
        rmSync(home, { recursive: true, force: true });
      } catch {
        // a temp directory; the OS reclaims it
      }
    });

    it('ends the asking run with the delivered answer, and the next run gets its own', async () => {
      const session = await HermesTuiSession.open(channel, null);
      const signals: SubagentSignal[] = [];
      session.subagents.watch((signal) => signals.push(signal));

      const first = readRun(session);
      void session.send({ text: 'please delegate this' });
      const run1 = await first;

      session.discardStale?.();
      const second = readRun(session);
      void session.send({ text: 'second question' });
      const run2 = await second;

      // Evidence for the change record, whatever the outcome.
      console.log('model calls:', seen.join(' '));
      console.log('run 1 (%d ms):', run1.ms, run1.events.map((e) => e.type).join(' '));
      console.log('run 1 text:', JSON.stringify(words(run1.events)));
      console.log('run 1 usage:', JSON.stringify(run1.events.filter((e) => e.type === 'usage')));
      console.log('run 2 (%d ms):', run2.ms, run2.events.map((e) => e.type).join(' '));
      console.log('run 2 text:', JSON.stringify(words(run2.events)));
      console.log(
        'subagent signals:',
        JSON.stringify(signals.map((s) => [s.phase, s.delegationId, s.usage])),
      );

      expect(seen).toContain('delivery');
      expect(run1.events.at(-1)).toMatchObject({ type: 'run.completed' });
      // The interim status is progress, said apart; the answer is the delivered result alone.
      expect(words(run1.events)).not.toContain('INTERIM');
      expect(
        run1.events
          .filter(
            (e): e is Extract<AgentEvent, { type: 'reasoning.delta' }> =>
              e.type === 'reasoning.delta',
          )
          .map((e) => e.text)
          .join(''),
      ).toContain('INTERIM: working on it');
      expect(words(run1.events)).toContain('FINAL: the child said ready');
      expect(words(run2.events)).toBe('SECOND ANSWER');
      expect(run2.events.at(-1)).toMatchObject({ type: 'run.completed' });
      await session.close();
    }, 600_000);
  },
);
