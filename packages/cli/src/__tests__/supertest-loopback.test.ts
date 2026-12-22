import type { AddressInfo, Server } from 'net';
import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';

describe('supertest ephemeral servers', () => {
  it('bind 127.0.0.1, not the wildcard address another local service can shadow', async () => {
    const app = express();
    app.get('/address', (req, res) => {
      const { server } = req.socket as unknown as { server: Server };
      res.json({ address: (server.address() as AddressInfo).address, query: req.query });
    });

    const res = await request(app).get('/address').query({ a: '1' }).expect(200);

    expect(res.body).toEqual({ address: '127.0.0.1', query: { a: '1' } });
  });
});
