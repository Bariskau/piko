// Side-effect-free helpers shared by the panel tests. Nothing here needs a DOM, so the plain
// logic tests can import it without loading happy-dom.
import { AssertionError } from 'node:assert';

import type { Api } from '../../extension/panel/api.ts';
import type {
  SourceActionResult,
  SourceChangeAction,
  SourceChangeArgs,
  SourceInspection,
} from '../../extension/panel/types.ts';
import type { SourceCheck, SourceGuide } from '../../shared/source.ts';

/** `value`, or a failed assertion when it is null or undefined. */
export function must<T>(value: T, message = 'expected a value, got none'): NonNullable<T> {
  if (value === null || value === undefined) throw new AssertionError({ message });
  return value;
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
}
/** A promise settled by hand. */
export function deferred<T>(): Deferred<T> {
  // The executor runs synchronously, so the resolver is there before `resolve` can be called.
  const resolvers: Array<Deferred<T>['resolve']> = [];
  const promise = new Promise<T>((done) => {
    resolvers.push(done);
  });
  return { promise, resolve: (value) => resolvers[0](value) };
}

/**
 * A test double used in place of a browser or library object the code under test receives
 * (xterm's classes, a drop's DataTransfer). The double only implements what that code reads;
 * `reads` names those members and each one is checked to exist. This is the single place where
 * a partial double takes the type of the real thing.
 */
export function standIn<T extends object>(
  double: object,
  reads: ReadonlyArray<keyof T & string>,
): T {
  const implemented = (value: object): value is T => reads.every((member) => member in value);
  if (!implemented(double))
    throw new AssertionError({
      message: 'test double lacks ' + reads.filter((member) => !(member in double)).join(', '),
    });
  return double;
}

export type SourceAction = 'guide' | 'check' | 'inspect' | SourceChangeAction;
export type SourceReply = SourceGuide | SourceCheck | SourceInspection | SourceActionResult;
/** `api.source` with its real overloads, answered by one handler for every action. */
export function fakeSource(
  reply: (projectId: string, action: SourceAction, args?: SourceChangeArgs) => Promise<SourceReply>,
): Api['source'] {
  function source(projectId: string, action: 'guide'): Promise<SourceGuide>;
  function source(projectId: string, action: 'check'): Promise<SourceCheck>;
  function source(projectId: string, action: 'inspect'): Promise<SourceInspection>;
  function source(
    projectId: string,
    action: SourceChangeAction,
    args: SourceChangeArgs,
  ): Promise<SourceActionResult>;
  function source(
    projectId: string,
    action: SourceAction,
    args?: SourceChangeArgs,
  ): Promise<SourceReply> {
    return reply(projectId, action, args);
  }
  return source;
}

/** A complete `inspect` reply: an idle local project unless `fields` say otherwise. */
export function inspection(fields: Partial<SourceInspection> = {}): SourceInspection {
  return {
    status: 'ready',
    scripts: [],
    docker: { containers: [] },
    local: { running: false },
    ...fields,
  };
}
