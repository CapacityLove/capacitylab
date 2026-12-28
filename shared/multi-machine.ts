// Прогон на нескольких машинах (`regions` или медиа сверх одной машины): что в нём не делится долями плана. Одно
// правило для Worker (400 regions_unsupported до списания) и для предупреждений `check` в CLI.

/** Движок даёт setup и teardown до 60 с каждому: на столько дольше живут машина и окно, и за столько платит прогон. */
export const SETUP_TEARDOWN_S = 60

/** Почему такой прогон идёт только с одной машины; undefined — делится. */
export function multiMachineRefusal(run: {
  /** Закрытая модель: фиксированное число пользователей с общей очередью итераций. */
  readonly closed?: boolean
  /** Умеет ли движок прогона раздать пользователей машинам (`distributed.closed-many`). */
  readonly closedSplits?: boolean
  /** Поиск комнат (`search.unit: "rooms"`): ступень держит комнаты на одной машине. */
  readonly roomSearch?: boolean
  /** Workflow ждёт конца другого: конец на всех машинах сразу никто не считает. */
  readonly chained?: boolean
}): string | undefined {
  if (run.closed === true && run.closedSplits !== true)
    return "A closed model (a fixed number of users) runs from one region only: its rate comes from one shared iteration queue, not a share of the plan."
  if (run.roomSearch === true)
    return "A search of rooms (search.unit: rooms) runs from one region only: distributed room search is not supported. Use region instead of regions for this run."
  if (run.chained === true)
    return "A workflow that waits for another (`after`) runs from one region only: no machine knows when the other one ended everywhere. Use region instead of regions for this run."
  return undefined
}
