/** 一般子程序不繼承批次憑證、新舊服務授權及預熱設定。 */
export function childEnvironment(source = process.env) {
  const reserved = /^BDD_(?:(?:API|FIXTURE|UI|SERVICE|SERVICE_NEXT)_TOKEN|PREWARM_(?:QUEUE|POLICY))$/i;
  const legacy = /^DT_PILOT_(?:NEXT_)?GRANT$/i;
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    !reserved.test(key) && !legacy.test(key) && !/^BDD_ROUND_/i.test(key)));
}
