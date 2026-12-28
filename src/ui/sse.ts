// События Datastar для SSE: `datastar-patch-elements` ставит HTML на место элемента с тем же id.

/**
 * Событие патча: каждая строка HTML — своя строка `data: elements`. Строку в SSE кончает и одиночный `\r`: пропущенный
 * сквозь, он дал бы тексту клиента (имени прогона) начать своё поле и своё событие.
 */
export function patchElements(html: string, mode?: "replace"): string {
  const lines = html.split(/\r\n|\r|\n/u).map((line) => `data: elements ${line}`)
  return `event: datastar-patch-elements\n${mode === undefined ? "" : `data: mode ${mode}\n`}${lines.join("\n")}\n\n`
}
