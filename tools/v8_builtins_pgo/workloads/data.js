'use strict';

const { EventEmitter } = require('events');
const { AsyncLocalStorage } = require('async_hooks');

class Order {
  #items = [];

  constructor({ id, customer, createdAt, items }) {
    this.id = id;
    this.customer = customer;
    this.createdAt = new Date(createdAt);
    for (const item of items) {
      this.#items.push({ ...item });
    }
  }

  get total() {
    return this.#items.reduce((sum, { price, quantity }) => sum + price * quantity, 0);
  }

  get items() {
    return this.#items.slice();
  }

  toJSON() {
    return { id: this.id, customer: this.customer, createdAt: this.createdAt, items: this.#items };
  }
}

function random(seed) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

function createOrders(next, count) {
  return Array.from({ length: count }, (_, id) => ({
    id: `order-${id.toString(36).padStart(6, '0')}`,
    customer: `customer-${Math.floor(next() * 100)}`,
    createdAt: 1700000000000 + Math.floor(next() * 1e10),
    items: Array.from({ length: 1 + Math.floor(next() * 5) }, () => ({
      sku: `sku-${Math.floor(next() * 500)}`,
      price: Math.round(next() * 10000) / 100,
      quantity: 1 + Math.floor(next() * 4),
    })),
  }));
}

function summarize(input) {
  const orders = JSON.parse(input).map((order) => new Order(order));
  const byCustomer = Map.groupBy(orders, ({ customer }) => customer);
  const skus = new Set(orders.flatMap(({ items }) => items.map(({ sku }) => sku)));
  const summary = Object.fromEntries(
    [...byCustomer]
      .map(([customer, list]) => [customer, {
        count: list.length,
        total: list.reduce((sum, order) => sum + order.total, 0),
        latest: list.toSorted((a, b) => b.createdAt - a.createdAt)[0].createdAt.toISOString(),
      }])
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const { length } = Object.entries(summary).filter(([, { total }]) => total > 500);
  return { summary, skus: skus.size, length, orders };
}

function render(template, values) {
  return template
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => values[key] ?? '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .join('\n');
}

function parseHeaders(text) {
  const headers = { __proto__: null };
  for (const line of text.split('\r\n')) {
    const index = line.indexOf(':');
    if (index > 0) {
      headers[line.slice(0, index).toLowerCase()] = line.slice(index + 1).trim();
    }
  }
  return headers;
}

function* chunk(array, size) {
  for (let i = 0; i < array.length; i += size) {
    yield array.slice(i, i + size);
  }
}

function encode(records) {
  const buffers = [];
  for (const { id, total } of records) {
    const name = Buffer.from(id);
    const header = Buffer.alloc(10);
    header.writeUInt16BE(name.length, 0);
    header.writeDoubleLE(total, 2);
    buffers.push(header, name);
  }
  return Buffer.concat(buffers);
}

function decode(buffer) {
  const records = [];
  for (let offset = 0; offset < buffer.length;) {
    const length = buffer.readUInt16BE(offset);
    const total = buffer.readDoubleLE(offset + 2);
    records.push({ id: buffer.toString('utf8', offset + 10, offset + 10 + length), total });
    offset += 10 + length;
  }
  return records;
}

async function processOrders(orders, storage) {
  const emitter = new EventEmitter();
  const seen = new WeakMap();
  emitter.on('order', (order) => seen.set(order, storage.getStore()));
  for (const batch of chunk(orders, 25)) {
    await Promise.all(batch.map(async (order) => {
      await null;
      emitter.emit('order', order);
      if (order.total < 0) {
        throw new RangeError('Invalid total');
      }
      return order.total;
    }));
  }
  return orders.every((order) => seen.has(order));
}

async function main() {
  const next = random(42);
  const storage = new AsyncLocalStorage();
  const template = '<h1>{{ title }}</h1>\n\n<p>{{ body }}</p>   \n<a href="{{url}}">{{ title }}</a>\n';
  const headers = 'Host: example.com\r\nContent-Type: text/html\r\nX-Request-Id: 1234\r\n\r\n';
  for (let i = 0; i < 400; i++) {
    const { summary, orders } = summarize(JSON.stringify(createOrders(next, 200)));
    for (const [title, { total }] of Object.entries(summary)) {
      render(template, { title, body: total.toFixed(2), url: `/customers/${encodeURIComponent(title)}` });
      parseHeaders(headers);
    }
    decode(encode(orders));
    structuredClone(summary);
    await storage.run({ i }, () => processOrders(orders, storage));
  }
}

main();
