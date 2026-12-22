import { expect, it } from 'vitest';
import { shopifyAddress } from '../src/shops/shopifyAddress.js';

it.each([
  ['bloom', 'bloom.myshopify.com'],
  [' Bloom-Flowers.myshopify.com ', 'bloom-flowers.myshopify.com'],
  ['https://bloom.myshopify.com/admin/products', 'bloom.myshopify.com'],
  ['https://admin.shopify.com/store/bloom', 'bloom.myshopify.com'],
  ['admin.shopify.com/store/bloom-2/orders?x=1', 'bloom-2.myshopify.com'],
  ['www.bloom.example', null],
  ['bloom.myshopify.com.evil.example', null],
  ['evil.example/bloom.myshopify.com', null],
  ['-bloom', null],
  ['', null],
])('%s is %s', (typed, address) => {
  expect(shopifyAddress(typed)).toBe(address);
});
