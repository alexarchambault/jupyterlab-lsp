import { JupyterFrontEnd } from '@jupyterlab/application';
import {
  ILanguageServerManager,
  ILSPDocumentConnectionManager,
  VirtualDocument
} from '@jupyterlab/lsp';
import { nullTranslator } from '@jupyterlab/translation';
import { Signal } from '@lumino/signaling';

import { IWorkDoneProgress } from '../workDoneProgress';

import { LSPStatus } from './statusbar';

interface IFakeConnection {
  isConnected: boolean;
  isInitialized: boolean;
  workDoneProgress?: Map<string, IWorkDoneProgress>;
  workDoneProgressChanged?: Signal<IFakeConnection, void>;
}

function createConnection(
  progress: IWorkDoneProgress[] = [],
  options: { initialized?: boolean; tracksProgress?: boolean } = {}
): IFakeConnection {
  const connection: IFakeConnection = {
    isConnected: true,
    isInitialized: options.initialized ?? true
  };
  if (options.tracksProgress ?? true) {
    connection.workDoneProgress = new Map(
      progress.map((p, i) => [`token-${i}`, p])
    );
    connection.workDoneProgressChanged = new Signal(connection);
  }
  return connection;
}

function createDocument(
  uri: string,
  foreign: VirtualDocument[] = []
): VirtualDocument {
  return {
    uri,
    idPath: uri,
    language: 'python',
    foreignDocuments: new Map(foreign.map(document => [document.uri, document]))
  } as unknown as VirtualDocument;
}

/**
 * Create a model for a widget whose virtual documents have these connections.
 */
function createModel(
  documents: VirtualDocument[],
  connections: Map<string, IFakeConnection>
) {
  const widget = {};
  const adapter = { widget, virtualDocument: documents[0] };
  const languageServerManager = {
    statusCode: 200,
    sessions: new Map([
      ['pylsp', { spec: { languages: ['python'], display_name: 'pylsp' } }]
    ]),
    getMatchingServers: () => ['pylsp']
  } as unknown as ILanguageServerManager;
  const connectionManager = {
    adapters: new Map([['adapter', adapter]]),
    connections,
    documents: new Map(documents.map(document => [document.uri, document])),
    languageServerManager,
    connected: new Signal({}),
    initialized: new Signal({}),
    disconnected: new Signal({}),
    closed: new Signal({}),
    documentsChanged: new Signal({})
  };
  const model = new LSPStatus.Model(
    { currentWidget: widget } as unknown as JupyterFrontEnd.IShell,
    nullTranslator.load('jupyterlab_lsp')
  );
  model.languageServerManager = languageServerManager;
  model.connectionManager =
    connectionManager as unknown as ILSPDocumentConnectionManager;
  return { model, connectionManager };
}

describe('LSPStatus.Model', () => {
  it('shows the status of servers with no work in progress', () => {
    const document = createDocument('main');
    const { model } = createModel(
      [document],
      new Map([['main', createConnection()]])
    );
    expect(model.workDoneProgress).toEqual([]);
    expect(model.shortMessage).toBe('Fully initialized');
    expect(model.longMessage).not.toContain('\n');
  });

  it('shows the work in progress of servers', () => {
    const document = createDocument('main');
    const { model } = createModel(
      [document],
      new Map([
        [
          'main',
          createConnection([
            { title: 'Indexing...', message: 'module.py', percentage: 0 }
          ])
        ]
      ])
    );
    expect(model.shortMessage).toBe('Indexing…');
    expect(model.longMessage).toContain('\nIndexing: module.py (0%)');
  });

  it('counts the other work in progress', () => {
    const document = createDocument('main');
    const { model } = createModel(
      [document],
      new Map([
        [
          'main',
          createConnection([
            { title: 'Indexing…' },
            { title: 'Building', percentage: 50 }
          ])
        ]
      ])
    );
    expect(model.shortMessage).toBe('Indexing… (+1)');
    expect(model.longMessage).toContain('\nIndexing\nBuilding (50%)');
  });

  it('reports the progress of connections shared by documents once', () => {
    const foreign = createDocument('foreign');
    const main = createDocument('main', [foreign]);
    const connection = createConnection([{ title: 'Indexing' }]);
    const { model } = createModel(
      [main, foreign],
      new Map([
        ['main', connection],
        ['foreign', connection]
      ])
    );
    expect(model.workDoneProgress).toEqual([{ title: 'Indexing' }]);
  });

  it('shows the status of servers yet to be initialized over their progress', () => {
    const document = createDocument('main');
    const { model } = createModel(
      [document],
      new Map([
        [
          'main',
          createConnection([{ title: 'Indexing' }], { initialized: false })
        ]
      ])
    );
    expect(model.shortMessage).toBe('Initializing…');
  });

  it('supports connections that do not track progress', () => {
    const document = createDocument('main');
    const { model } = createModel(
      [document],
      new Map([['main', createConnection([], { tracksProgress: false })]])
    );
    expect(model.workDoneProgress).toEqual([]);
    expect(model.shortMessage).toBe('Fully initialized');
  });

  it('follows the progress of connections, until disposed', () => {
    const document = createDocument('main');
    const connections = new Map<string, IFakeConnection>();
    const { model, connectionManager } = createModel([document], connections);
    // counts changes after disposal too, unlike listeners
    const changed = jest.spyOn(model.stateChanged, 'emit');

    // connections opened once the model is created
    const connection = createConnection();
    connections.set('main', connection);
    connectionManager.connected.emit(undefined);
    expect(changed).toHaveBeenCalledTimes(1);

    connection.workDoneProgress!.set('token', { title: 'Indexing' });
    connection.workDoneProgressChanged!.emit();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(model.shortMessage).toBe('Indexing…');

    model.dispose();
    connection.workDoneProgressChanged!.emit();
    connectionManager.connected.emit(undefined);
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe('LSPStatus', () => {
  it('disposes its model', () => {
    const status = new LSPStatus(
      true,
      {} as JupyterFrontEnd.IShell,
      nullTranslator.load('jupyterlab_lsp')
    );
    const model = status.model;
    status.dispose();
    expect(model.isDisposed).toBe(true);
  });
});
