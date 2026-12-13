import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearOutbox,
  enqueueOutbox,
  flushOutbox,
  mergeCloudWithPending,
  readOutbox,
} from './syncOutbox'

beforeEach(() => {
  clearOutbox()
})

describe('enqueueOutbox', () => {
  it('keeps the latest write for the same record', () => {
    enqueueOutbox({
      collection: 'foods',
      id: 'a',
      kind: 'upsert',
      payload: { name: 'Старое' },
    })
    enqueueOutbox({
      collection: 'foods',
      id: 'a',
      kind: 'upsert',
      payload: { name: 'Новое' },
    })
    const queue = readOutbox()
    expect(queue).toHaveLength(1)
    expect(queue[0]?.payload).toEqual({ name: 'Новое' })
  })

  it('replaces a pending create with a delete', () => {
    enqueueOutbox({ collection: 'meals', id: 'm', kind: 'upsert', payload: { rawText: 'хлеб' } })
    enqueueOutbox({ collection: 'meals', id: 'm', kind: 'delete' })
    expect(readOutbox().map((op) => op.kind)).toEqual(['delete'])
  })
})

describe('mergeCloudWithPending', () => {
  const food = (id: string, name: string) => ({ id, name })

  it('keeps a product that exists only on the device', () => {
    const merged = mergeCloudWithPending(
      [food('cloud', 'Хлеб')],
      [food('cloud', 'Хлеб'), food('local', 'Творог')],
      readQueue('foods', 'local', 'upsert'),
      'foods',
    )
    expect(merged.map((item) => item.id)).toEqual(['cloud', 'local'])
  })

  it('prefers the on-device edit over a stale cloud copy', () => {
    const merged = mergeCloudWithPending(
      [food('a', 'Старое')],
      [food('a', 'Новое')],
      readQueue('foods', 'a', 'upsert'),
      'foods',
    )
    expect(merged).toEqual([food('a', 'Новое')])
  })

  it('hides a record deleted offline until the server catches up', () => {
    const merged = mergeCloudWithPending(
      [food('a', 'Хлеб'), food('b', 'Сыр')],
      [food('b', 'Сыр')],
      readQueue('foods', 'a', 'delete'),
      'foods',
    )
    expect(merged.map((item) => item.id)).toEqual(['b'])
  })
})

describe('flushOutbox', () => {
  it('drops uploaded ops and keeps the rest after a failure', async () => {
    enqueueOutbox({ collection: 'foods', id: 'ok', kind: 'upsert', payload: { name: 'Ок' } })
    enqueueOutbox({ collection: 'foods', id: 'bad', kind: 'upsert', payload: { name: 'Сеть' } })
    enqueueOutbox({ collection: 'meals', id: 'later', kind: 'upsert', payload: {} })

    await flushOutbox('uid', async (_uid, op) => {
      if (op.id === 'bad') throw new Error('offline')
    })

    expect(readOutbox().map((op) => op.id)).toEqual(['bad', 'later'])
  })

  it('does not drop an edit that landed while the upload was in flight', async () => {
    enqueueOutbox({ collection: 'foods', id: 'a', kind: 'upsert', payload: { name: '1' } })
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const pending = flushOutbox('uid', async (_uid, op) => {
      if (op.id === 'a' && op.payload?.name === '1') {
        enqueueOutbox({ collection: 'foods', id: 'a', kind: 'upsert', payload: { name: '2' } })
        await gate
      }
    })
    release()
    await pending

    const left = readOutbox()
    expect(left).toHaveLength(1)
    expect(left[0]?.payload).toEqual({ name: '2' })
  })
})

function readQueue(
  collection: 'foods',
  id: string,
  kind: 'upsert' | 'delete',
): ReturnType<typeof readOutbox> {
  return [
    {
      key: `${collection}:${id}`,
      collection,
      id,
      kind,
      rev: 1,
    },
  ]
}
