import { BlockList, isIP } from "node:net";

export type TrustProxyFunction = (address: string, hopIndex: number) => boolean;
export type TrustProxySetting = false | TrustProxyFunction;

const NO_TRUST_VALUES = new Set(["false", "off", "none", "0"]);

interface ProxyRange {
  address: string;
  prefix: number;
  family: "ipv4" | "ipv6";
}

function parseRange(entry: string): ProxyRange {
  const raw = entry.trim();
  if (!raw) throw new Error("TRUST_PROXY contém item vazio");
  if (raw.toLowerCase() === "loopback") {
    return { address: "127.0.0.0", prefix: 8, family: "ipv4" };
  }
  const [addressPart, prefixPart, extra] = raw.split("/");
  if (extra !== undefined) throw new Error(`TRUST_PROXY inválido: ${raw}`);
  const ipVersion = isIP(addressPart);
  if (ipVersion !== 4 && ipVersion !== 6) {
    throw new Error(`TRUST_PROXY inválido: ${raw} não é IP/CIDR`);
  }
  const family = ipVersion === 4 ? "ipv4" : "ipv6";
  const maxPrefix = ipVersion === 4 ? 32 : 128;
  let prefix = maxPrefix;
  if (prefixPart !== undefined) {
    if (!/^\d+$/.test(prefixPart)) {
      throw new Error(`TRUST_PROXY inválido: máscara de ${raw}`);
    }
    prefix = Number.parseInt(prefixPart, 10);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
      throw new Error(`TRUST_PROXY inválido: máscara fora do intervalo em ${raw}`);
    }
  }
  return { address: addressPart, prefix, family };
}

function checkAddress(list: BlockList, address: string): boolean {
  const normalized = address.trim();
  if (!normalized) return false;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (isIP(mapped) === 4) return list.check(mapped, "ipv4");
  }
  const version = isIP(normalized);
  if (version === 4) return list.check(normalized, "ipv4");
  if (version === 6) return list.check(normalized, "ipv6");
  return false;
}

function buildChecker(ranges: ProxyRange[]): TrustProxyFunction {
  const list = new BlockList();
  for (const range of ranges) {
    list.addSubnet(range.address, range.prefix, range.family);
  }
  return (address: string) => checkAddress(list, address);
}

function buildLoopbackChecker(): TrustProxyFunction {
  const list = new BlockList();
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addAddress("::1", "ipv6");
  return (address: string) => checkAddress(list, address);
}

/**
 * Configuração explícita de proxies confiáveis para `trust proxy` do Express.
 *
 * - `TRUST_PROXY` ausente/vazio/`loopback`: confia apenas em loopback
 *   (nginx local em 127.0.0.1/::1). Acesso externo direto não consegue
 *   falsificar X-Forwarded-For/Proto.
 * - `false`/`off`/`none`/`0`: não confia em nenhum proxy (acesso direto).
 * - lista separada por vírgula de IPs/CIDRs: confia somente nessas origens.
 * - valor inválido falha na inicialização (não cai em default inseguro).
 */
export function createTrustProxySetting(raw: string | undefined): TrustProxySetting {
  const value = (raw ?? "").trim();
  if (!value) return buildLoopbackChecker();
  if (NO_TRUST_VALUES.has(value.toLowerCase())) return false;
  if (value.toLowerCase() === "loopback") return buildLoopbackChecker();
  const entries = value.split(",").map((entry) => entry.trim());
  if (entries.some((entry) => !entry)) {
    throw new Error("TRUST_PROXY contém item vazio");
  }
  return buildChecker(entries.map(parseRange));
}
