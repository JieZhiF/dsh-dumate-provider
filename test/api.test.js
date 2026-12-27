/**
 * Web account APIs: HTTP status and body semantics.
 *
 * A local mock server exercises the real `webCall` without a cookie or the
 * network. The important regression is an empty or non-JSON 200 body: it used
 * to count as success and made the balance read as zero.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'

import { webCall } from '../src/api.js'

async function mockApi() {
  const server = http.createServer((req, res) => {
    if (req.url === '/empty') {
      res.writeHead(200, { 'content-type': 'text/json' })
      res.end('')
      return
    }
    if (req.url === '/html') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html>error</html>')
      return
    }
    if (req.url === '/quota') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, result: { totalPoints: '8100.00' } }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ success: false, message: 'not found' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => server.close(resolve)) }
}

test('webCall treats an empty 200 body as a failure', async () => {
  const mock = await mockApi()
  try {
    const response = await webCall({ cookie: 'BDUSS=x' }, '/empty', { base: mock.base })
    assert.equal(response.ok, false)
    assert.equal(response.json, null)
    assert.match(response.error, /空响应|非 JSON/)
  } finally {
    await mock.close()
  }
})

test('webCall treats a non-JSON 200 body as a failure', async () => {
  const mock = await mockApi()
  try {
    const response = await webCall({ cookie: 'BDUSS=x' }, '/html', { base: mock.base })
    assert.equal(response.ok, false)
    assert.match(response.error, /空响应|非 JSON/)
  } finally {
    await mock.close()
  }
})

test('webCall still accepts a valid JSON response and reports its payload', async () => {
  const mock = await mockApi()
  try {
    const response = await webCall({ cookie: 'BDUSS=x' }, '/quota', { base: mock.base })
    assert.equal(response.ok, true)
    assert.equal(response.json.result.totalPoints, '8100.00')
    assert.equal(response.error, undefined)
  } finally {
    await mock.close()
  }
})
