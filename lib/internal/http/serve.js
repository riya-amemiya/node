'use strict';

const {
  ArrayIsArray,
  ArrayPrototypePush,
  JSONParse,
  MathFloor,
  MathMin,
  NumberMAX_SAFE_INTEGER,
  ObjectEntries,
  ObjectKeys,
  Promise,
  PromisePrototypeThen,
  RegExpPrototypeExec,
  StringPrototypeCharCodeAt,
  StringPrototypeSplit,
  StringPrototypeToLowerCase,
  Symbol,
  SymbolAsyncIterator,
  SymbolIterator,
  TypedArrayPrototypeGetBuffer,
  TypedArrayPrototypeGetByteLength,
  TypedArrayPrototypeGetByteOffset,
  Uint8Array,
} = primordials;

const net = require('net');
const { markTransferMode } = require('internal/worker/js_transferable');
const {
  symbols: { owner_symbol },
} = require('internal/async_hooks');
const {
  ConnResetException,
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_INVALID_STATE,
    ERR_OUT_OF_RANGE,
  },
} = require('internal/errors');
const { getOptionValue } = require('internal/options');
const {
  emitExperimentalWarning,
  kEmptyObject,
} = require('internal/util');
const {
  isAnyArrayBuffer,
  isArrayBufferView,
} = require('internal/util/types');
const {
  validateFunction,
  validateInteger,
  validateObject,
} = require('internal/validators');
const { kAcceptHandle } = require('internal/net');
const { chunkExpression } = require('internal/http/common');
const { STATUS_CODES } = require('internal/http/server');
const {
  validateHeaderName,
  validateHeaderValue,
} = require('internal/http/outgoing');
const { clearInterval, setInterval } = require('timers');
const { allMethods } = internalBinding('http_parser');
const {
  Connection,
  Server: ServerHandle,
  kBodyAll,
  kBodyStream,
  kFlagClose,
  kFlagHasDate,
  kFlagHasLength,
  kFlagTextType,
} = internalBinding('http_serve');

const closeExpression = /(?:^|\W)close(?:$|\W)/i;

const kBody = Symbol('kBody');
const kBodyUsed = Symbol('kBodyUsed');
const kConnection = Symbol('kConnection');
const kDrain = Symbol('kDrain');
const kError = Symbol('kError');
const kHandle = Symbol('kHandle');
const kHandler = Symbol('kHandler');
const kHasBody = Symbol('kHasBody');
const kHeaders = Symbol('kHeaders');
const kInterval = Symbol('kInterval');
const kOnError = Symbol('kOnError');
const kPending = Symbol('kPending');
const kRawHeaders = Symbol('kRawHeaders');

const reasons = [];
for (const { 0: code, 1: reason } of ObjectEntries(STATUS_CODES)) {
  ArrayPrototypePush(reasons, +code, reason);
}

function parseHeaders(raw) {
  const headers = { __proto__: null };
  const fields = StringPrototypeSplit(raw, '\n');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const name = fields[i];
    const value = fields[i + 1];
    const previous = headers[name];
    if (name === 'set-cookie') {
      if (previous === undefined) {
        headers[name] = [value];
      } else {
        ArrayPrototypePush(previous, value);
      }
    } else if (previous === undefined) {
      headers[name] = value;
    } else {
      headers[name] = `${previous}${name === 'cookie' ? '; ' : ', '}${value}`;
    }
  }
  return headers;
}

function activeConnection(request) {
  const connection = request[kConnection];
  if (connection === null) {
    throw request[kError] ?? new ERR_INVALID_STATE('The request has already been completed');
  }
  return connection;
}

function waitForBody(request) {
  activeConnection(request);
  return new Promise((resolve, reject) => {
    request[kPending] = { __proto__: null, resolve, reject };
  });
}

async function consumeBody(request, take) {
  if (request[kBodyUsed]) {
    throw new ERR_INVALID_STATE.TypeError('The body has already been consumed');
  }
  const connection = activeConnection(request);
  request[kBodyUsed] = true;
  if (!connection.pull(kBodyAll)) {
    await waitForBody(request);
    activeConnection(request);
  }
  return take(connection);
}

function takeText(connection) {
  return connection.takeText();
}

function takeJSON(connection) {
  return JSONParse(connection.takeText());
}

function takeBytes(connection) {
  const buffer = connection.takeBytes();
  return new Uint8Array(TypedArrayPrototypeGetBuffer(buffer),
                        TypedArrayPrototypeGetByteOffset(buffer),
                        TypedArrayPrototypeGetByteLength(buffer));
}

function takeArrayBuffer(connection) {
  return TypedArrayPrototypeGetBuffer(new Uint8Array(takeBytes(connection)));
}

function createBodyStream(request) {
  const { ReadableStream } = require('internal/webstreams/readablestream');
  let started = false;
  return new ReadableStream({
    __proto__: null,
    async pull(controller) {
      if (!started) {
        if (request[kBodyUsed]) {
          throw new ERR_INVALID_STATE.TypeError('The body has already been consumed');
        }
        request[kBodyUsed] = true;
        started = true;
      }
      while (true) {
        const connection = activeConnection(request);
        const complete = connection.pull(kBodyStream);
        const bytes = takeBytes(connection);
        const hasBytes = TypedArrayPrototypeGetByteLength(bytes) > 0;
        if (hasBytes) controller.enqueue(bytes);
        if (complete) controller.close();
        if (hasBytes || complete) return;
        await waitForBody(request);
      }
    },
  }, { __proto__: null, highWaterMark: 0 });
}

class ServeRequest {
  constructor(connection, method, url, rawHeaders, hasBody) {
    this.method = method;
    this.url = url;
    this[kConnection] = connection;
    this[kRawHeaders] = rawHeaders;
    this[kHeaders] = undefined;
    this[kHasBody] = hasBody;
    this[kBody] = undefined;
    this[kBodyUsed] = false;
    this[kPending] = undefined;
    this[kDrain] = undefined;
    this[kError] = undefined;
  }

  get headers() {
    return this[kHeaders] ??= parseHeaders(this[kRawHeaders]);
  }

  get body() {
    if (!this[kHasBody]) return null;
    return this[kBody] ??= createBodyStream(this);
  }

  get bodyUsed() {
    return this[kBodyUsed];
  }

  text() {
    return consumeBody(this, takeText);
  }

  json() {
    return consumeBody(this, takeJSON);
  }

  bytes() {
    return consumeBody(this, takeBytes);
  }

  arrayBuffer() {
    return consumeBody(this, takeArrayBuffer);
  }
}

function release(request, error) {
  const pending = request[kPending];
  const drain = request[kDrain];
  request[kConnection].request = null;
  request[kConnection] = null;
  request[kError] = error;
  request[kPending] = undefined;
  request[kDrain] = undefined;
  pending?.reject(error ??
    new ERR_INVALID_STATE('The response was sent before the body was received'));
  drain?.();
}

class HeaderBlock {
  constructor(keepLength) {
    this.text = '';
    this.flags = 0;
    this.hasType = false;
    this.keepLength = keepLength;
  }

  append(name, value) {
    validateHeaderName(name);
    validateHeaderValue(name, value);
    switch (name.length) {
      case 4:
        if (StringPrototypeToLowerCase(name) === 'date') this.flags |= kFlagHasDate;
        break;
      case 10:
        switch (StringPrototypeToLowerCase(name)) {
          case 'connection':
            if (RegExpPrototypeExec(closeExpression, value) !== null) this.flags |= kFlagClose;
            return;
          case 'keep-alive':
            return;
        }
        break;
      case 12:
        if (StringPrototypeToLowerCase(name) === 'content-type') this.hasType = true;
        break;
      case 14:
        if (StringPrototypeToLowerCase(name) === 'content-length') {
          if (!this.keepLength) return;
          this.flags |= kFlagHasLength;
        }
        break;
      case 17:
        if (StringPrototypeToLowerCase(name) === 'transfer-encoding') {
          if (RegExpPrototypeExec(chunkExpression, value) !== null) return;
          throw new ERR_INVALID_ARG_VALUE('response.headers', value, 'must not set a transfer coding');
        }
        break;
    }
    this.text += `${name}: ${value}\r\n`;
  }

  appendAll(headers) {
    if (headers === undefined || headers === null) return;
    validateObject(headers, 'response.headers');
    if (typeof headers[SymbolIterator] === 'function') {
      for (const { 0: name, 1: value } of headers) this.append(name, value);
      return;
    }
    const names = ObjectKeys(headers);
    for (let i = 0; i < names.length; i++) {
      const value = headers[names[i]];
      if (ArrayIsArray(value)) {
        for (let j = 0; j < value.length; j++) this.append(names[i], value[j]);
      } else {
        this.append(names[i], value);
      }
    }
  }
}

function getStatus(response) {
  const { status } = response;
  if (status === undefined) return 200;
  validateInteger(status, 'response.status', 200, 999);
  return status;
}

function createHeaderBlock(response, status, isHead) {
  const { body } = response;
  const block = new HeaderBlock((body === undefined || body === null) && (isHead || status === 304));
  block.appendAll(response.headers);
  if (typeof body === 'string' && !block.hasType) block.flags |= kFlagTextType;
  return block;
}

function isIterable(body) {
  return typeof body === 'object' &&
    (typeof body[SymbolAsyncIterator] === 'function' ||
     typeof body[SymbolIterator] === 'function');
}

function isStaticBody(body) {
  return body === undefined || body === null || typeof body === 'string' ||
    isArrayBufferView(body) || isAnyArrayBuffer(body);
}

function toNativeBody(body) {
  return isAnyArrayBuffer(body) ? new Uint8Array(body) : body;
}

function validateChunk(chunk) {
  if (typeof chunk === 'string' || isArrayBufferView(chunk)) return chunk;
  if (isAnyArrayBuffer(chunk)) return new Uint8Array(chunk);
  throw new ERR_INVALID_ARG_TYPE(
    'chunk', ['string', 'ArrayBuffer', 'Buffer', 'TypedArray', 'DataView'], chunk);
}

async function sendStream(connection, request, body) {
  try {
    for await (const chunk of body) {
      if (request[kConnection] === null) return;
      if (!connection.write(validateChunk(chunk))) {
        await new Promise((resolve) => {
          request[kDrain] = resolve;
        });
      }
      if (request[kConnection] === null) return;
    }
  } catch (error) {
    if (request[kConnection] === null) return;
    release(request);
    connection.destroy();
    throwUncaught(error);
    return;
  }
  if (request[kConnection] === null) return;
  release(request);
  connection.end();
}

function sendResponse(request, response) {
  const connection = request[kConnection];
  if (connection === null) return;

  if (typeof response === 'string') {
    release(request);
    connection.respond(200, '', response, kFlagTextType);
    return;
  }
  if (response === null || typeof response !== 'object') {
    throw new ERR_INVALID_ARG_TYPE('response', ['string', 'Object'], response);
  }

  const { body } = response;
  const status = getStatus(response);
  const block = createHeaderBlock(response, status, request.method === 'HEAD');
  if (isStaticBody(body)) {
    release(request);
    connection.respond(status, block.text, toNativeBody(body), block.flags);
    return;
  }
  if (!isIterable(body)) {
    throw new ERR_INVALID_ARG_TYPE(
      'response.body',
      ['string', 'ArrayBuffer', 'Buffer', 'TypedArray', 'DataView', 'Iterable', 'AsyncIterable'],
      body);
  }
  if (request.method === 'HEAD' || status === 204 || status === 304) {
    release(request);
    connection.writeHead(status, block.text, block.flags);
    if (typeof body.cancel === 'function') {
      PromisePrototypeThen(body.cancel(), undefined, () => {});
    }
    return;
  }
  connection.writeHead(status, block.text, block.flags);
  sendStream(connection, request, body);
}

function throwUncaught(error) {
  process.nextTick(() => {
    throw error;
  });
}

function sendFailure(request, error) {
  const connection = request[kConnection];
  if (connection === null) return;
  release(request);
  connection.respond(500, '', undefined, 0);
  throwUncaught(error);
}

function handleError(request, error, onError) {
  if (request[kConnection] === null) return;
  if (onError === undefined) {
    sendFailure(request, error);
    return;
  }
  try {
    settleResponse(request, onError(error, request), undefined);
  } catch (err) {
    sendFailure(request, err);
  }
}

async function sendAsyncResponse(request, response) {
  sendResponse(request, await response);
}

function settleResponse(request, response, onError) {
  if (typeof response?.then === 'function') {
    PromisePrototypeThen(
      sendAsyncResponse(request, response),
      undefined,
      (error) => handleError(request, error, onError));
  } else {
    sendResponse(request, response);
  }
}

function onRequest(method, url, rawHeaders, hasBody) {
  const { server } = this;
  const request = new ServeRequest(this, allMethods[method], url, rawHeaders, hasBody);
  this.request = request;
  try {
    settleResponse(request, server[kHandler](request), server[kOnError]);
  } catch (error) {
    handleError(request, error, server[kOnError]);
  }
}

function onBody() {
  const { request } = this;
  if (request === null) return;
  const pending = request[kPending];
  request[kPending] = undefined;
  pending?.resolve();
}

function onDrain() {
  const { request } = this;
  if (request === null) return;
  const drain = request[kDrain];
  request[kDrain] = undefined;
  drain?.();
}

function onAbort() {
  if (this.request !== null) {
    release(this.request, new ConnResetException('aborted'));
  }
}

function onClose() {
  const server = this[owner_symbol];
  server._connections--;
  server._emitCloseIfDrained();
}

function notFound() {
  return { __proto__: null, status: 404 };
}

function getTimeout(options, name, defaultValue) {
  const value = options[name];
  if (value === undefined) return defaultValue;
  validateInteger(value, `options.${name}`, 0);
  return value;
}

function onListening() {
  this[kHandle].stopKeepAlive(false);
  clearInterval(this[kInterval]);
  this[kInterval] = setInterval(() => {
    this[kHandle].checkTimeouts(this.headersTimeout,
                                this.requestTimeout,
                                this.keepAliveTimeout);
  }, this.connectionsCheckingInterval).unref();
}

class HttpServe extends net.Server {
  constructor(options, handler) {
    super(options);
    markTransferMode(this, false, false);

    const { maxHeaderSize, maxRequestBodySize, onError, routes } = options;
    if (maxHeaderSize !== undefined) {
      validateInteger(maxHeaderSize, 'options.maxHeaderSize', 1, 0xffffffff);
    }
    if (maxRequestBodySize !== undefined) {
      validateInteger(maxRequestBodySize, 'options.maxRequestBodySize', 0);
    }
    if (onError !== undefined) validateFunction(onError, 'options.onError');
    if (routes !== undefined) validateObject(routes, 'options.routes');

    this.requestTimeout = getTimeout(options, 'requestTimeout', 300_000);
    this.headersTimeout = getTimeout(
      options,
      'headersTimeout',
      this.requestTimeout === 0 ? 60_000 : MathMin(60_000, this.requestTimeout));
    if (this.requestTimeout > 0 && this.headersTimeout > this.requestTimeout) {
      throw new ERR_OUT_OF_RANGE('headersTimeout', '<= requestTimeout', this.headersTimeout);
    }
    this.keepAliveTimeout = getTimeout(options, 'keepAliveTimeout', 65_000);
    this.connectionsCheckingInterval =
      getTimeout(options, 'connectionsCheckingInterval', 30_000);

    this[kHandler] = handler;
    this[kOnError] = onError;
    this[kInterval] = undefined;
    const keepAliveSeconds = MathFloor(this.keepAliveTimeout / 1000);
    this[kHandle] = new ServerHandle(
      reasons,
      maxHeaderSize ?? getOptionValue('--max-http-header-size'),
      maxRequestBodySize ?? NumberMAX_SAFE_INTEGER,
      keepAliveSeconds > 0 ?
        `Connection: keep-alive\r\nKeep-Alive: timeout=${keepAliveSeconds}\r\n` :
        'Connection: keep-alive\r\n',
      onRequest,
      onBody,
      onDrain,
      onAbort,
      onClose);

    if (routes !== undefined) {
      const paths = ObjectKeys(routes);
      for (let i = 0; i < paths.length; i++) this.#setRoute(paths[i], routes[paths[i]]);
    }
    this.on('listening', onListening);
  }

  #setRoute(path, route) {
    if (StringPrototypeCharCodeAt(path, 0) !== 47) {
      throw new ERR_INVALID_ARG_VALUE('options.routes', path, 'must have keys that start with "/"');
    }
    const response = typeof route === 'string' ? { __proto__: null, body: route } : route;
    validateObject(response, `options.routes['${path}']`);
    if (!isStaticBody(response.body)) {
      throw new ERR_INVALID_ARG_TYPE(
        `options.routes['${path}'].body`,
        ['string', 'ArrayBuffer', 'Buffer', 'TypedArray', 'DataView'],
        response.body);
    }
    const status = getStatus(response);
    const block = createHeaderBlock(response, status, false);
    this[kHandle].setRoute(path, status, block.text, toNativeBody(response.body), block.flags);
  }

  [kAcceptHandle](handle) {
    handle.setNoDelay?.(true);
    handle[owner_symbol] = this;
    this._connections++;
    const connection = new Connection(this[kHandle], handle);
    connection.server = this;
    connection.request = null;
    connection.start();
  }

  close(callback) {
    clearInterval(this[kInterval]);
    this[kHandle].stopKeepAlive(true);
    super.close(callback);
    this.closeIdleConnections();
    return this;
  }

  closeIdleConnections() {
    this[kHandle].closeIdle();
  }

  closeAllConnections() {
    this[kHandle].closeAll();
  }
}

function serve(options, handler) {
  emitExperimentalWarning('http.serve()');
  if (typeof options === 'function') {
    handler = options;
    options = kEmptyObject;
  }
  validateObject(options, 'options');
  if (handler !== undefined) validateFunction(handler, 'handler');
  const server = new HttpServe(options, handler ?? notFound);
  if (options.fd !== undefined || options.handle !== undefined || options.path !== undefined) {
    return server.listen(options);
  }
  return server.listen({ __proto__: null, port: 0, ...options });
}

module.exports = { serve };
