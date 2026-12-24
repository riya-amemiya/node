declare namespace InternalHttpServeBinding {
  type Body = string | ArrayBufferView | null | undefined;

  class Server {
    constructor(
      reasons: Array<number | string>,
      maxHeaderSize: number,
      maxRequestBodySize: number,
      keepAliveHeader: string,
      onRequest: (method: number, url: string, headers: string, hasBody: boolean) => void,
      onBody: () => void,
      onDrain: () => void,
      onAbort: () => void,
      onClose: () => void,
    );

    setRoute(path: string, status: number, headers: string, body: Body, flags: number): void;
    checkTimeouts(headersTimeout: number, requestTimeout: number, keepAliveTimeout: number): void;
    closeIdle(): void;
    closeAll(): void;
    stopKeepAlive(stop: boolean): void;
  }

  class Connection {
    constructor(server: Server, handle: object);

    start(): void;
    respond(status: number, headers: string, body: Body, flags: number): void;
    writeHead(status: number, headers: string, flags: number): void;
    write(chunk: string | ArrayBufferView): boolean;
    end(): void;
    pull(mode: number): boolean;
    takeText(): string;
    takeBytes(): Uint8Array;
    destroy(): void;
  }
}

export interface HttpServeBinding {
  Server: typeof InternalHttpServeBinding.Server;
  Connection: typeof InternalHttpServeBinding.Connection;
  kFlagHasDate: number;
  kFlagClose: number;
  kFlagTextType: number;
  kFlagHasLength: number;
  kBodyAll: number;
  kBodyStream: number;
}
