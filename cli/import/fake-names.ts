/** Имена вымышленных данных у Postman, falso (Artillery) и faker (k6) → виды `fake` в LOAD/. Нет точной пары — undefined. */
const TYPES: Readonly<Record<string, string>> = {
  firstname: "first_name",
  lastname: "last_name",
  fullname: "full_name",
  "person.name": "full_name",
  "name.findname": "full_name",
  email: "email",
  exampleemail: "email",
  phonenumber: "phone",
  "phone.number": "phone",
  username: "username",
  city: "city",
  street: "street",
  streetname: "street",
  zip: "postcode",
  zipcode: "postcode",
  country: "country",
  company: "company",
  companyname: "company",
  "company.name": "company",
  jobtitle: "job",
  word: "word",
  loremword: "word",
  sentence: "sentence",
  loremsentence: "sentence",
  paragraph: "paragraph",
  loremparagraph: "paragraph",
  url: "url",
  ip: "ipv4",
  ipv4: "ipv4",
  ipv6: "ipv6",
  useragent: "user_agent",
  iban: "iban",
  bankaccountiban: "iban",
}

/** `randomFirstName`, `randFirstName`, `person.firstName` → `first_name`. */
export function fakeType(what: string): string | undefined {
  const name = what.replace(/^(?:random|rand|fake)(?=[A-Z])/u, "").toLowerCase()
  const last = name.slice(name.lastIndexOf(".") + 1)
  const key = [name, last].find((key) => Object.hasOwn(TYPES, key))
  return key === undefined ? undefined : TYPES[key]
}
