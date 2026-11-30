import { ILSPConnection, Method } from '@jupyterlab/lsp';
import { ISignal } from '@lumino/signaling';

/**
 * Work in progress in a language server, as last reported by it.
 *
 * Same as `ILSPConnection.IWorkDoneProgress` of the versions of
 * `@jupyterlab/lsp` that track work-done progress, which former versions lack.
 */
export interface IWorkDoneProgress {
  /**
   * What is being done, like "Indexing".
   */
  title: string;

  /**
   * Details, like the current step.
   */
  message?: string;

  /**
   * Completion percentage, between 0 and 100, if known.
   */
  percentage?: number;
}

/**
 * Whether connections of the running version of `@jupyterlab/lsp` track
 * work-done progress.
 *
 * Servers only report the progress of their work once the client accepts
 * the progress token they create for it, which versions of `@jupyterlab/lsp`
 * that don't track work-done progress refuse.
 */
export function isWorkDoneProgressSupported(): boolean {
  return (Object.values(Method.ServerRequest) as string[]).includes(
    'window/workDoneProgress/create'
  );
}

/**
 * Members of `ILSPConnection` in the versions of `@jupyterlab/lsp` that track
 * work-done progress.
 */
interface IWorkDoneProgressConnection {
  readonly workDoneProgress?: ReadonlyMap<number | string, IWorkDoneProgress>;
  readonly workDoneProgressChanged?: ISignal<ILSPConnection, void>;
}

/**
 * Work the language server of a connection reports to be in progress.
 *
 * Always empty with versions of `@jupyterlab/lsp` that don't track it.
 */
export function workDoneProgress(
  connection: ILSPConnection
): IWorkDoneProgress[] {
  const progress = (connection as IWorkDoneProgressConnection).workDoneProgress;
  return progress ? [...progress.values()] : [];
}

/**
 * Signal emitted when the work-done progress of a connection changes.
 *
 * Undefined with versions of `@jupyterlab/lsp` that don't track it.
 */
export function workDoneProgressChanged(
  connection: ILSPConnection
): ISignal<ILSPConnection, void> | undefined {
  return (connection as IWorkDoneProgressConnection).workDoneProgressChanged;
}
