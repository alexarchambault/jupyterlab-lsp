import { PageConfig } from '@jupyterlab/coreutils';
import { Signal } from '@lumino/signaling';

import {
  KERNEL_LSP_COMM_TARGET,
  KernelCommSocket,
  KernelLanguageServerProvider
} from './kernel_servers';

class FakeComm {
  onMsg: ((msg: any) => void) | null = null;
  onClose: ((msg: any) => void) | null = null;
  isDisposed = false;
  open = jest.fn();
  send = jest.fn();
  close = jest.fn(() => {
    this.isDisposed = true;
  });
}

function fakeKernel(id: string, supportedFeatures: string[], lsp?: object) {
  const comm = new FakeComm();
  return {
    id,
    name: 'scala',
    status: 'idle',
    info: Promise.resolve({
      language_info: { name: 'scala', mimetype: 'text/x-scala' },
      supported_features: supportedFeatures,
      lsp
    }),
    createComm: jest.fn(() => comm),
    statusChanged: new Signal<any, any>({}),
    disposed: new Signal<any, any>({}),
    comm
  };
}

function fakeContext(path: string, kernel: ReturnType<typeof fakeKernel>) {
  return {
    path,
    session: { kernel },
    kernelChanged: new Signal<any, any>({}),
    statusChanged: new Signal<any, any>({}),
    disposed: new Signal<any, any>({})
  };
}

function setStatus(
  context: ReturnType<typeof fakeContext>,
  status: string
): void {
  context.session.kernel.status = status;
  context.statusChanged.emit(status);
}

function fakeTracker(contexts: ReturnType<typeof fakeContext>[]) {
  return {
    forEach: (fn: (panel: any) => void) =>
      contexts.forEach(sessionContext => fn({ sessionContext })),
    widgetAdded: new Signal<any, any>({})
  };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('KernelLanguageServerProvider', () => {
  it('provides servers for kernels supporting LSP, scoped to their notebooks', async () => {
    const lspKernel = fakeKernel('k1', ['lsp']);
    const otherKernel = fakeKernel('k2', []);
    const provider = new KernelLanguageServerProvider(
      fakeTracker([
        fakeContext('a.ipynb', lspKernel),
        fakeContext('b.ipynb', otherKernel)
      ]) as any
    );
    await flush();

    const { sessions, specs, transport } = await provider.fetch();
    expect(Object.keys(sessions!)).toEqual(['kernel-k1-0']);
    expect((specs as any)['kernel-k1-0'].languages).toEqual(['scala']);
    expect((specs as any)['kernel-k1-0'].mime_types).toEqual(['text/x-scala']);
    expect(Object.keys(transport!)).toEqual(['kernel-k1-0']);

    const id = 'kernel-k1-0' as any;
    expect(provider.matchesDocument(id, { documentPath: 'a.ipynb' })).toBe(
      true
    );
    expect(provider.matchesDocument(id, { documentPath: 'b.ipynb' })).toBe(
      false
    );
    expect(provider.matchesDocument(id, {})).toBe(false);
  });

  it('changes the server of a kernel when it restarts', async () => {
    const kernel = fakeKernel('k1', ['lsp']);
    const context = fakeContext('a.ipynb', kernel);
    const provider = new KernelLanguageServerProvider(
      fakeTracker([context]) as any
    );
    await flush();
    const sessionsChanged = jest.fn();
    provider.sessionsChanged.connect(sessionsChanged);

    setStatus(context, 'busy');
    await flush();
    setStatus(context, 'idle');
    await flush();
    expect(sessionsChanged).not.toHaveBeenCalled();

    setStatus(context, 'restarting');
    await flush();
    expect(sessionsChanged).toHaveBeenCalledTimes(1);
    expect(Object.keys((await provider.fetch()).sessions!)).toEqual([]);

    setStatus(context, 'starting');
    await flush();
    expect(sessionsChanged).toHaveBeenCalledTimes(1);

    setStatus(context, 'idle');
    await flush();
    expect(sessionsChanged).toHaveBeenCalledTimes(2);
    expect(Object.keys((await provider.fetch()).sessions!)).toEqual([
      'kernel-k1-1'
    ]);
  });

  it('ignores kernels failing to reply to info requests', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const failingKernel = fakeKernel('k1', ['lsp']);
    failingKernel.info = Promise.reject(new Error('Kernel is dead'));
    const provider = new KernelLanguageServerProvider(
      fakeTracker([
        fakeContext('a.ipynb', failingKernel),
        fakeContext('b.ipynb', fakeKernel('k2', ['lsp']))
      ]) as any
    );
    await flush();

    expect(Object.keys((await provider.fetch()).sessions!)).toEqual([
      'kernel-k2-0'
    ]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('KernelLanguageServerProvider document roots', () => {
  const id = 'kernel-k1-0' as any;

  async function provider(lsp: object, contexts = [] as any[]) {
    const kernel = fakeKernel('k1', ['lsp'], lsp);
    const result = new KernelLanguageServerProvider(
      fakeTracker([fakeContext('a.ipynb', kernel), ...contexts]) as any
    );
    await flush();
    return result;
  }

  const matches = (
    provider: KernelLanguageServerProvider,
    documentPath: string
  ) => provider.matchesDocument(id, { documentPath } as any);

  afterEach(() => {
    PageConfig.setOption('rootUri', '');
  });

  it('matches files under document roots, opened via the symbolic link', async () => {
    const p = await provider({ document_roots: ['/deps/', '/src', 'rel'] });
    expect(matches(p, '.lsp_symlink/deps/a/A.java')).toBe(true);
    expect(matches(p, '.lsp_symlink/src/B.scala')).toBe(true);
    expect(matches(p, '.lsp_symlink/src2/B.scala')).toBe(false);
    expect(matches(p, '.lsp_symlink/src')).toBe(false);
    expect(matches(p, '.lsp_symlink/rel/C.scala')).toBe(false);
    expect(matches(p, 'deps/a/A.java')).toBe(false);
  });

  it('matches files under document roots in the root directory', async () => {
    PageConfig.setOption('rootUri', 'file:///home/user%20name');
    const p = await provider({ document_roots: ['/home/user name/deps'] });
    expect(matches(p, 'deps/a/A.java')).toBe(true);
    expect(matches(p, '.lsp_symlink/home/user name/deps/A.java')).toBe(true);
    expect(matches(p, 'deps2/A.java')).toBe(false);
    expect(matches(p, 'RTC:deps/a/A.java')).toBe(false);
  });

  it('keeps notebooks under document roots for their own kernel', async () => {
    PageConfig.setOption('rootUri', 'file:///home/user');
    const p = await provider({ document_roots: ['/home/user'] }, [
      fakeContext('b.ipynb', fakeKernel('k2', ['lsp']))
    ]);
    expect(matches(p, 'a.ipynb')).toBe(true);
    expect(matches(p, 'b.ipynb')).toBe(false);
    expect(matches(p, 'B.scala')).toBe(true);
  });

  it('adds the languages of documents under roots', async () => {
    const specOf = async (lsp: object) =>
      ((await (await provider(lsp)).fetch()).specs as any)[id];

    expect(
      (
        await specOf({
          document_roots: ['/deps'],
          document_languages: ['java', 'scala', 'java', '', 1]
        })
      ).languages
    ).toEqual(['scala', 'java']);
    expect((await specOf({ document_languages: ['java'] })).languages).toEqual([
      'scala'
    ]);
    expect(
      (await specOf({ document_roots: 'deps', document_languages: ['java'] }))
        .languages
    ).toEqual(['scala']);
  });
});

describe('KernelCommSocket', () => {
  it('exchanges JSON-RPC messages over a comm', async () => {
    const kernel = fakeKernel('k1', ['lsp']);
    const socket = new KernelCommSocket(kernel as any);
    const onopen = jest.fn();
    const onmessage = jest.fn();
    const onclose = jest.fn();
    socket.onopen = onopen;
    socket.onmessage = onmessage;
    socket.onclose = onclose;

    expect(kernel.createComm).toHaveBeenCalledWith(KERNEL_LSP_COMM_TARGET);
    expect(kernel.comm.open).toHaveBeenCalled();
    expect(onopen).not.toHaveBeenCalled();
    await flush();
    expect(onopen).toHaveBeenCalled();

    socket.send('{"jsonrpc":"2.0","id":1,"method":"initialize"}');
    expect(kernel.comm.send).toHaveBeenCalledWith({
      message: { jsonrpc: '2.0', id: 1, method: 'initialize' }
    });

    kernel.comm.onMsg!({
      content: { data: { message: { jsonrpc: '2.0', id: 1, result: {} } } }
    });
    expect(JSON.parse(onmessage.mock.calls[0][0].data)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {}
    });

    socket.close();
    expect(kernel.comm.close).toHaveBeenCalled();
    expect(onclose).toHaveBeenCalledTimes(1);
    socket.close();
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it('reports comms closed by the kernel', async () => {
    const kernel = fakeKernel('k1', ['lsp']);
    const socket = new KernelCommSocket(kernel as any);
    const onclose = jest.fn();
    socket.onclose = onclose;
    await flush();

    kernel.comm.onClose!({});
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(onclose.mock.calls[0][0].reason).toBe('Comm closed by the kernel');
  });

  it('ignores comm messages without JSON-RPC message', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const kernel = fakeKernel('k1', ['lsp']);
    const socket = new KernelCommSocket(kernel as any);
    const onmessage = jest.fn();
    socket.onmessage = onmessage;
    await flush();

    kernel.comm.onMsg!({ content: { data: {} } });
    expect(onmessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('closes when the kernel restarts or is disposed of', async () => {
    for (const lose of [
      (kernel: ReturnType<typeof fakeKernel>) =>
        kernel.statusChanged.emit('restarting'),
      (kernel: ReturnType<typeof fakeKernel>) => kernel.disposed.emit(void 0)
    ]) {
      const kernel = fakeKernel('k1', ['lsp']);
      const socket = new KernelCommSocket(kernel as any);
      const onclose = jest.fn();
      socket.onclose = onclose;
      await flush();

      kernel.statusChanged.emit('busy');
      expect(onclose).not.toHaveBeenCalled();
      lose(kernel);
      expect(onclose).toHaveBeenCalledTimes(1);
      expect(socket.readyState).toBe(WebSocket.CLOSED);
    }
  });

  it('closes when sending over a disposed comm', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const kernel = fakeKernel('k1', ['lsp']);
    const socket = new KernelCommSocket(kernel as any);
    const onclose = jest.fn();
    socket.onclose = onclose;
    await flush();

    kernel.comm.isDisposed = true;
    socket.send('{"jsonrpc":"2.0","method":"initialized"}');
    expect(kernel.comm.send).not.toHaveBeenCalled();
    expect(onclose).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('does not open once closed', async () => {
    const kernel = fakeKernel('k1', ['lsp']);
    const socket = new KernelCommSocket(kernel as any);
    const onopen = jest.fn();
    socket.onopen = onopen;
    socket.close();
    await flush();
    expect(onopen).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });
});
