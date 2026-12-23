export function shopifyAddress(typed: string): string | null {
  const trimmed = typed.trim().toLowerCase();
  let rest = trimmed;

  if (rest.startsWith('https://')) {
    rest = rest.slice(8);
  } else if (rest.startsWith('http://')) {
    rest = rest.slice(7);
  }

  const adminRegex = /^admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)(?:[/?#].*)?$/;
  const myShopifyRegex = /^([a-z0-9][a-z0-9-]*)\.myshopify\.com(?:[/?#].*)?$/;
  const simpleNameRegex = /^[a-z0-9][a-z0-9-]*$/;

  if (adminRegex.test(rest)) {
    const match = adminRegex.exec(rest);
    if (match?.[1]) return match[1] + '.myshopify.com';
  }

  if (myShopifyRegex.test(rest)) {
    const match = myShopifyRegex.exec(rest);
    if (match?.[1]) return match[1] + '.myshopify.com';
  }

  if (simpleNameRegex.test(rest)) {
    return rest + '.myshopify.com';
  }

  return null;
}
