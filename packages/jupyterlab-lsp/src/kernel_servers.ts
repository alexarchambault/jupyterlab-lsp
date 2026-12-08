import {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import { ISessionContext } from '@jupyterlab/apputils';
import { PageConfig } from '@jupyterlab/coreutils';
import {
  ILanguageServerManager,
  ILanguageServerProvider,
  ILSPDocumentConnectionManager,
  TLanguageServerId
} from '@jupyterlab/lsp';
import { INotebookTracker } from '@jupyterlab/notebook';
import { Kernel, KernelMessage } from '@jupyterlab/services';
import { JSONObject } from '@lumino/coreutils';
import { ISignal, Signal } from '@lumino/signaling';

import * as SCHEMA from './_schema';
import { PLUGIN_ID } from './tokens';

/**
 * Feature listed in `supported_features` of `kernel_info_reply` by kernels
 * that provide a language server for their own language.
 */
export const KERNEL_LSP_FEATURE = 'lsp';

/**
 * Target name of the comms carrying LSP messages to and from kernels.
 *
 * Each comm is a distinct LSP session. Each comm message holds one JSON-RPC
 * message, under the `message` key of its data.
 */
export const KERNEL_LSP_COMM_TARGET = 'jupyter.lsp';

const LIVE_KERNEL_STATUSES: Kernel.Status[] = ['idle', 'busy'];

/**
 * Kernel statuses after which comms are gone: kernels dispose of their comms
 * when restarting, without closing them.
 */
const COMM_LOST_KERNEL_STATUSES: Kernel.Status[] = [
  'restarting',
  'autorestarting',
  'dead'
];

/**
 * Directory JupyterLab opens files outside of its root directory from (see
 * `NavigationFeature`): a symbolic link to `/` in the root directory.
 */
const LSP_SYMLINK = '.lsp_symlink';

interface IKernelServer {
  kernel: Kernel.IKernelConnection;
  session: SCHEMA.LanguageServerSession;
  /**
   * Directories whose files (other than notebooks) the language server of the
   * kernel handles too, like the sources of dependencies that definitions
   * lead to: `lsp.document_roots` in `kernel_info_reply`.
   */
  documentRoots: string[];
}

/**
 * Minimal WebSocket stand-in exchanging JSON-RPC messages over a kernel comm,
 * implementing what `vscode-ws-jsonrpc` relies on.
 */
export class KernelCommSocket {
  constructor(kernel: Kernel.IKernelConnection) {
    this._kernel = kernel;
    this._comm = kernel.createComm(KERNEL_LSP_COMM_TARGET);
    this._comm.onMsg = msg => {
      const message = msg.content.data?.message;
      if (message === undefined) {
        console.warn('Ignoring kernel LSP comm message without message', msg);
        return;
      }
      this.onmessage?.(
        new MessageEvent('message', { data: JSON.stringify(message) })
      );
    };
    this._comm.onClose = () => {
      this._onClosed(1000, 'Comm closed by the kernel');
    };
    // comms are disposed of, without being closed, along with their kernel
    kernel.statusChanged.connect(this._onKernelStatusChanged, this);
    kernel.disposed.connect(this._onKernelDisposed, this);
    this._comm.open();
    // Handlers are set right after the socket is created, so delay the event
    this._openTimeout = setTimeout(() => {
      this._openTimeout = null;
      if (this.readyState === WebSocket.CONNECTING) {
        this.readyState = WebSocket.OPEN;
        this.onopen?.(new Event('open'));
      }
    }, 0);
  }

  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readyState: number = WebSocket.CONNECTING;

  send(data: string): void {
    if (this._comm.isDisposed) {
      this._onClosed(1006, 'Comm disposed of');
    }
    if (this.readyState !== WebSocket.OPEN) {
      console.warn('Kernel LSP comm is not open, dropping message', data);
      return;
    }
    this._comm.send({ message: JSON.parse(data) as JSONObject });
  }

  close(): void {
    if (!this._comm.isDisposed) {
      this._comm.close();
    }
    this._onClosed(1000, 'Comm closed by the client');
  }

  private _onKernelStatusChanged(
    _: Kernel.IKernelConnection,
    status: Kernel.Status
  ): void {
    if (COMM_LOST_KERNEL_STATUSES.includes(status)) {
      this._onClosed(1006, `Kernel ${status}`);
    }
  }

  private _onKernelDisposed(): void {
    this._onClosed(1006, 'Kernel disposed of');
  }

  private _onClosed(code: number, reason: string): void {
    if (this.readyState === WebSocket.CLOSED) {
      return;
    }
    this.readyState = WebSocket.CLOSED;
    if (this._openTimeout !== null) {
      clearTimeout(this._openTimeout);
      this._openTimeout = null;
    }
    this._kernel.statusChanged.disconnect(this._onKernelStatusChanged, this);
    this._kernel.disposed.disconnect(this._onKernelDisposed, this);
    this.onclose?.(
      new CloseEvent('close', { code, reason, wasClean: code === 1000 })
    );
  }

  private _kernel: Kernel.IKernelConnection;
  private _comm: Kernel.IComm;
  private _openTimeout: ReturnType<typeof setTimeout> | null = null;
}

/**
 * Language servers provided by the kernels of open notebooks.
 *
 * Each kernel advertising `KERNEL_LSP_FEATURE` provides one server, scoped
 * to the notebooks using that kernel.
 */
export class KernelLanguageServerProvider implements ILanguageServerProvider {
  constructor(notebookTracker: INotebookTracker) {
    notebookTracker.forEach(panel => this._track(panel.sessionContext));
    notebookTracker.widgetAdded.connect((_, panel) =>
      this._track(panel.sessionContext)
    );
  }

  readonly id = PLUGIN_ID + ':kernel-servers';

  get sessionsChanged(): ISignal<ILanguageServerProvider, void> {
    return this._sessionsChanged;
  }

  async fetch(): Promise<ILanguageServerProvider.IFetchResult> {
    const sessions: { [key: string]: SCHEMA.LanguageServerSession } = {};
    const specs: { [key: string]: SCHEMA.LanguageServerSpec } = {};
    const transport: ILanguageServerProvider.ITransportFactoryMap = {};
    for (const [id, server] of this._servers) {
      sessions[id] = server.session;
      specs[id] = server.session.spec;
      // sockets only need to provide what the LSP connection uses
      transport[id] = () =>
        new KernelCommSocket(server.kernel) as unknown as WebSocket;
    }
    return { sessions, specs, transport };
  }

  matchesDocument(
    languageServerId: TLanguageServerId,
    options: ILanguageServerManager.IGetServerIdOptions
  ): boolean {
    const server = this._servers.get(languageServerId);
    if (!server || options.documentPath === undefined) {
      return false;
    }
    // notebooks are only for the server of their own kernel
    for (const context of this._contexts) {
      if (context.path === options.documentPath) {
        return context.session?.kernel?.id === server.kernel.id;
      }
    }
    return isUnderRoots(options.documentPath, server.documentRoots);
  }

  private _track(context: ISessionContext): void {
    const update = () => void this._update().catch(console.warn);
    const onStatusChanged = (_: ISessionContext, status: Kernel.Status) => {
      const kernel = context.session?.kernel;
      // restarted kernels keep their id, but lose their comms
      if (kernel && (status === 'restarting' || status === 'autorestarting')) {
        this._generations.set(
          kernel.id,
          (this._generations.get(kernel.id) ?? 0) + 1
        );
      }
      update();
    };
    this._contexts.add(context);
    context.kernelChanged.connect(update);
    context.statusChanged.connect(onStatusChanged);
    context.disposed.connect(() => {
      this._contexts.delete(context);
      context.kernelChanged.disconnect(update);
      context.statusChanged.disconnect(onStatusChanged);
      update();
    });
    update();
  }

  private async _update(): Promise<void> {
    const update = ++this._updateCount;
    const kernels = new Map<string, Kernel.IKernelConnection>();
    for (const context of this._contexts) {
      const kernel = context.session?.kernel;
      if (kernel && LIVE_KERNEL_STATUSES.includes(kernel.status)) {
        kernels.set(kernel.id, kernel);
      }
    }

    // kernels failing to reply only lose their own servers
    const infos = (
      await Promise.all(
        [...kernels.values()].map(async kernel => {
          try {
            return [{ kernel, info: await kernel.info }];
          } catch (reason) {
            console.warn(`Could not get info of kernel ${kernel.id}`, reason);
            return [];
          }
        })
      )
    ).flat();
    // a later update started while waiting for kernel infos
    if (update !== this._updateCount) {
      return;
    }

    const servers = new Map<TLanguageServerId, IKernelServer>();
    for (const { kernel, info } of infos) {
      if (!info.supported_features?.includes(KERNEL_LSP_FEATURE)) {
        continue;
      }
      const generation = this._generations.get(kernel.id) ?? 0;
      const id = `kernel-${kernel.id}-${generation}` as TLanguageServerId;
      const documentRoots = kernelDocumentRoots(info);
      // languages of documents under roots are only for kernels with roots
      const documentLanguages = documentRoots.length
        ? kernelDocumentLanguages(info)
        : [];
      servers.set(id, {
        kernel,
        session: serverSession(kernel, info, documentLanguages),
        documentRoots
      });
    }

    const changed =
      servers.size !== this._servers.size ||
      [...servers.keys()].some(id => !this._servers.has(id));
    this._servers = servers;
    if (changed) {
      this._sessionsChanged.emit(void 0);
    }
  }

  private _contexts = new Set<ISessionContext>();
  /**
   * Restart counts of kernels, by kernel id; kept for kernels that are gone,
   * as kernels may come back, and their former servers must not be reused.
   */
  private _generations = new Map<string, number>();
  private _servers = new Map<TLanguageServerId, IKernelServer>();
  private _updateCount = 0;
  private _sessionsChanged = new Signal<ILanguageServerProvider, void>(this);
}

/**
 * `lsp` of a `kernel_info_reply`, not part of the Jupyter protocol
 */
interface IKernelLspInfo {
  /**
   * Directories whose files (other than notebooks) the language server of the
   * kernel handles too
   */
  document_roots?: unknown;
  /**
   * Languages of the files under `document_roots`, like `java` for the
   * sources of dependencies of a Scala kernel
   */
  document_languages?: unknown;
}

function kernelLspInfo(info: KernelMessage.IInfoReply): IKernelLspInfo {
  return (info as { lsp?: IKernelLspInfo }).lsp ?? {};
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((elem): elem is string => typeof elem === 'string')
    : [];
}

/**
 * `lsp.document_roots` of a `kernel_info_reply`, absolute paths without
 * trailing slashes; only POSIX paths are supported, others are ignored
 */
function kernelDocumentRoots(info: KernelMessage.IInfoReply): string[] {
  return stringArray(kernelLspInfo(info).document_roots)
    .filter(root => root.startsWith('/'))
    .map(root => root.replace(/\/+$/, ''));
}

/**
 * `lsp.document_languages` of a `kernel_info_reply`
 */
function kernelDocumentLanguages(info: KernelMessage.IInfoReply): string[] {
  return stringArray(kernelLspInfo(info).document_languages).filter(
    language => language.length
  );
}

/**
 * Absolute path of a document, given by its path relative to the root
 * directory of JupyterLab: files outside of this directory are opened via
 * `LSP_SYMLINK`, those in it are resolved against the root URI given by the
 * server extension, if any
 */
function absoluteDocumentPath(documentPath: string): string | null {
  const prefix = LSP_SYMLINK + '/';
  if (documentPath.startsWith(prefix)) {
    return '/' + documentPath.slice(prefix.length);
  }
  // paths on other drives than the local one, like `RTC:`, have no file
  if (/^[^/]*:/.test(documentPath)) {
    return null;
  }
  const rootUri = PageConfig.getOption('rootUri');
  const filePrefix = 'file://';
  if (!rootUri.startsWith(filePrefix + '/')) {
    return null;
  }
  const rootPath = decodeURIComponent(rootUri.slice(filePrefix.length));
  return rootPath.replace(/\/+$/, '') + '/' + documentPath.replace(/^\/+/, '');
}

/**
 * Whether a document, given by its path relative to the root directory of
 * JupyterLab, is a file under one of `roots`
 */
function isUnderRoots(documentPath: string, roots: string[]): boolean {
  if (!roots.length) {
    return false;
  }
  const path = absoluteDocumentPath(documentPath);
  return path !== null && roots.some(root => path.startsWith(root + '/'));
}

function serverSession(
  kernel: Kernel.IKernelConnection,
  info: KernelMessage.IInfoReply,
  documentLanguages: string[]
): SCHEMA.LanguageServerSession {
  const { name, mimetype } = info.language_info;
  const languages: [string, ...string[]] = [
    name,
    ...documentLanguages.filter(
      (language, idx) =>
        language !== name && documentLanguages.indexOf(language) === idx
    )
  ];
  return {
    handler_count: 1,
    last_handler_message_at: null,
    last_server_message_at: null,
    status: 'started',
    spec: {
      display_name: `${kernel.name} kernel`,
      languages,
      mime_types: mimetype ? [mimetype] : undefined,
      requires_documents_on_disk: false,
      version: 2
    }
  };
}

export const KERNEL_SERVERS_PLUGIN: JupyterFrontEndPlugin<void> = {
  id: PLUGIN_ID + ':kernel-servers',
  description: 'Use language servers provided by the kernels of notebooks.',
  requires: [ILSPDocumentConnectionManager, INotebookTracker],
  activate: (
    app: JupyterFrontEnd,
    connectionManager: ILSPDocumentConnectionManager,
    notebookTracker: INotebookTracker
  ) => {
    const { languageServerManager } = connectionManager;
    if (!languageServerManager.registerProvider) {
      console.warn(
        'Language server providers are not supported by this version of JupyterLab'
      );
      return;
    }
    languageServerManager.registerProvider(
      new KernelLanguageServerProvider(notebookTracker)
    );
  },
  autoStart: true
};
