import type { Server } from 'http';
import request from 'supertest';

// supertest calls `app.listen(0)` (wildcard `::`) but then connects to
// 127.0.0.1. macOS may hand out a wildcard port that another local process
// already holds on 127.0.0.1, and that process then answers our requests.
// Binding 127.0.0.1 itself makes the kernel skip those ports.
// See docs/testing-macos-port-collisions.md.

interface TestInternals {
  url: string;
  _server?: Server;
  serverAddress(app: Server, path: string): string;
  end(fn?: unknown): unknown;
}

const proto = request.Test.prototype as unknown as TestInternals;
const { serverAddress, end } = proto;

proto.serverAddress = function (app, path) {
  if (app.address()) return serverAddress.call(this, app, path);
  this._server = app.listen(0, '127.0.0.1');
  // Port not known yet: listening on an explicit host is asynchronous.
  return path;
};

proto.end = function (fn) {
  const server = this._server;
  if (!server || server.listening) return end.call(this, fn);
  server.once('listening', () => {
    this.url = serverAddress.call(this, server, this.url);
    end.call(this, fn);
  });
  return this;
};
