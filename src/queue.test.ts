import { assert, test } from 'orca/testing'
import { createQueue } from './queue'
const turn = () => new Promise<void>(r => setImmediate(r))
test('同时最多跑这么多条，补详情等列表都发出去才轮到，失败的也让出位置', async () => {
  const queue = createQueue(2), started: string[] = [], end = new Map<string, (ok?: boolean) => void>(), results: string[] = []
  const add = (id: string, later = false) => void queue(() => { started.push(id); return new Promise<string>((resolve, reject) => end.set(id, (ok = true) => ok ? resolve(id) : reject(new Error(id)))) }, later).then(r => results.push(r), e => results.push('! ' + e.message))
  add('详情一', true); add('详情二', true); add('详情三', true); add('列表一'); add('列表二')
  assert.deepEqual(started, ['详情一', '详情二'])
  end.get('详情一')!(false); await turn(); assert.deepEqual(started.slice(2), ['列表一'])
  end.get('列表一')!(); await turn(); end.get('列表二')!(); await turn()
  assert.deepEqual(started.slice(2), ['列表一', '列表二', '详情三'])
  assert.deepEqual(results, ['! 详情一', '列表一', '列表二'])
})
