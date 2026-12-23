import { describe, expect, it } from 'vitest';
import { tidyName } from '../src/util/tidyName.js';

describe('tidyName', () => {
  it('puts capitals right in a name typed all small or all in capitals', () => {
    expect(tidyName('ann')).toBe('Ann');
    expect(tidyName('ANN LEE')).toBe('Ann Lee');
    expect(tidyName('  mary   jane ')).toBe('Mary Jane');
    expect(tidyName('smith-jones')).toBe('Smith-Jones');
    expect(tidyName("O'NEILL")).toBe("O'Neill");
    expect(tidyName('élodie')).toBe('Élodie');
    expect(tidyName('ludwig van dyke')).toBe('Ludwig van Dyke');
    expect(tidyName('van dyke')).toBe('Van Dyke');
  });
  it('leaves names alone that someone wrote with care', () => {
    for (const name of ['Ann', 'McDonald', 'Ann lee', 'de la Cruz', '', '  ', 'J', 'JP', '李雷']) {
      expect(tidyName(name)).toBeNull();
    }
  });
});
