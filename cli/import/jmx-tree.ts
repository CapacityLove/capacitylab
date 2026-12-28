/** JMX → дерево элементов: у каждого класс, имя, свойства и дети из соседнего `hashTree`. DTD и сущности — отказ. */
import { SaxesParser } from "saxes"
import { importLimits, refuse, textOf, withoutBom } from "./limits.js"

export type Prop = string | Props | readonly Prop[]
export type Props = ReadonlyMap<string, Prop>
export type Element = Readonly<{
  /** Класс без пакета и пакет целиком: плагины узнаются по имени класса. */
  kind: string
  className: string
  name: string
  enabled: boolean
  props: Props
  children: readonly Element[]
  file: string
  line: number
}>
export type JmxFile = Readonly<{ version?: string; roots: readonly Element[] }>

const XML_DEPTH_MAX = 200

type Raw = { tag: string; attributes: Readonly<Record<string, string>>; children: Raw[]; text: string; line: number }

export function readJmx(source: string, file: string): JmxFile {
  // Свой DTD у плана не бывает; отказ до разбора не даёт раскрыться ни одной сущности.
  if (/<!DOCTYPE/iu.test(source))
    refuse("xml_doctype", `${file}: a plan with <!DOCTYPE is not read: remove the declaration`)
  const root: Raw = { tag: "", attributes: {}, children: [], text: "", line: 1 }
  const stack: Raw[] = [root]
  let count = 0
  const parser = new SaxesParser({ xmlns: false, position: true, fileName: file })
  parser.on("error", () => refuse("not_xml", `${file}: not valid XML at line ${parser.line}`))
  parser.on("doctype", () => refuse("xml_doctype", `${file}: a plan with <!DOCTYPE is not read`))
  parser.on("opentag", ({ name, attributes }) => {
    if (++count > importLimits.containers)
      refuse("too_many_nodes", `${file}: more than ${importLimits.containers} XML elements`)
    if (stack.length > XML_DEPTH_MAX) refuse("too_deep", `${file}: XML is nested deeper than ${XML_DEPTH_MAX}`)
    const node: Raw = {
      tag: name,
      attributes: attributes as Record<string, string>,
      children: [],
      text: "",
      line: parser.line,
    }
    stack.at(-1)!.children.push(node)
    stack.push(node)
  })
  parser.on("closetag", () => void stack.pop())
  const text = (piece: string) => void (stack.at(-1)!.text += piece)
  parser.on("text", text)
  parser.on("cdata", text)
  parser.write(withoutBom(source)).close()
  const plan = root.children.find(({ tag }) => tag === "jmeterTestPlan")
  if (plan === undefined) return refuse("not_jmx", `${file}: no jmeterTestPlan: this is not a JMeter plan`)
  const counter = { elements: 0 }
  const version = plan.attributes["jmeter"]
  return {
    ...(version === undefined ? {} : { version }),
    roots: plan.children.filter(({ tag }) => tag === "hashTree").flatMap((tree) => elementsOf(tree, file, counter)),
  }
}

/** `hashTree` — чередование элементов и их поддеревьев. */
function elementsOf(tree: Raw, file: string, counter: { elements: number }): readonly Element[] {
  return tree.children.flatMap((raw, index) => {
    if (raw.tag === "hashTree") return []
    if (++counter.elements > importLimits.nodes)
      refuse("too_many_nodes", `${file}: more than ${importLimits.nodes} elements`)
    const next = tree.children[index + 1]
    const className = raw.attributes["testclass"] ?? raw.tag
    return [
      {
        kind: className.split(".").at(-1)!,
        className,
        name: raw.attributes["testname"] ?? textOf(propsOf(raw).get("TestElement.name")) ?? "",
        enabled: raw.attributes["enabled"] !== "false",
        props: propsOf(raw),
        children: next?.tag === "hashTree" ? elementsOf(next, file, counter) : [],
        file,
        line: raw.line,
      },
    ]
  })
}

const propsOf = (raw: Raw): Props =>
  new Map(
    raw.children.flatMap((child): (readonly [string, Prop])[] => {
      // `<doubleProp><name>…</name><value>…</value></doubleProp>`: имя лежит внутри.
      const inner = (tag: string) => child.children.find((item) => item.tag === tag)?.text
      const name = child.attributes["name"] ?? inner("name")
      return name === undefined ? [] : [[name, propOf(child, inner("value"))]]
    }),
  )

function propOf(raw: Raw, inner: string | undefined): Prop {
  if (raw.tag === "collectionProp") return raw.children.map((child) => propOf(child, undefined))
  if (raw.tag === "elementProp" || raw.tag === "objProp") return propsOf(raw)
  return inner ?? raw.text
}

export const str = (props: Props | undefined, name: string): string => {
  const value = props?.get(name)
  return typeof value === "string" ? value : ""
}
export const flag = (props: Props, name: string): boolean => str(props, name) === "true"
export const items = (props: Props | undefined, name: string): readonly Prop[] => {
  const value = props?.get(name)
  return Array.isArray(value) ? (value as readonly Prop[]) : []
}
export const isProps = (value: Prop | undefined): value is Props => value instanceof Map
export const group = (props: Props | undefined, name: string): Props | undefined => {
  const value = props?.get(name)
  return isProps(value) ? value : undefined
}
export const texts = (props: Props, name: string): readonly string[] =>
  items(props, name).filter((item): item is string => typeof item === "string")
