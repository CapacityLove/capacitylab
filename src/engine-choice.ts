// Образ генератора. Прогон запоминает его тег: после выкладки идущий прогон доигрывает на своём.
export const tagOf = (image: string): string => image.slice(image.lastIndexOf(":") + 1)

/** Движок и версия (тег образа) — в описание прогона. */
export const engineBuildOf = ({ FLY_IMAGE }: { readonly FLY_IMAGE: string }) =>
  ({ name: "blood", version: tagOf(FLY_IMAGE) }) as const
