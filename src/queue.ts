/** 同时最多跑 max 条，其余排队；later 的（补详情）等列表都发出去了才轮到。 */
export type Queue = <T>(run: () => Promise<T>, later?: boolean) => Promise<T>
export function createQueue(max: number): Queue {
  const waiting: (() => void)[] = [], waitingLater: (() => void)[] = []
  let running = 0
  const next = () => { while (running < max) { const start = waiting.shift() ?? waitingLater.shift(); if (!start) return; running++; start() } }
  return (run, later) => new Promise((resolve, reject) => {
    (later ? waitingLater : waiting).push(() => void run().then(resolve, reject).finally(() => { running--; next() }))
    next()
  })
}
// 本机的命令再多会互相拖到超时：满载时单条已要 5 到 29 秒，超过 20 秒就被杀掉。
export const LOCAL_MAX = 6
/** 真机上本机的命令全走这一条。点击跳转和配对主机的不排。 */
export const localQueue = createQueue(LOCAL_MAX)
