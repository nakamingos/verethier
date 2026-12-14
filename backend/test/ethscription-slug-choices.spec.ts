import { ethscriptionSlugChoices } from '../src/services/discord-commands/utils/ethscription-slug-choices.util';

describe('Ethscriptions slug suggestions', () => {
  const catalog = [
    { slug: 'call-data-comrades', name: 'Call Data Comrades' },
    { slug: 'comrades-otd', name: 'Comrades of the Dead' },
    { slug: 'dysto-phunks', name: 'Dysto Phunks' },
    { slug: '24px', name: '24px' },
  ];

  it('matches slug or name, puts prefix matches first and labels with both', () => {
    expect(ethscriptionSlugChoices(catalog, 'comrades')).toEqual([
      { name: 'Comrades of the Dead · comrades-otd', value: 'comrades-otd' },
      { name: 'Call Data Comrades · call-data-comrades', value: 'call-data-comrades' },
    ]);
    expect(ethscriptionSlugChoices(catalog, 'call-data').map(choice => choice.value)).toEqual(['call-data-comrades']);
    expect(ethscriptionSlugChoices(catalog, 'phunk').map(choice => choice.value)).toEqual(['dysto-phunks']);
    expect(ethscriptionSlugChoices(catalog, '24px')).toEqual([{ name: '24px', value: '24px' }]);
  });

  it('lists up to 25 collections by name when nothing is typed', () => {
    const many = Array.from({ length: 30 }, (_, n) => ({ slug: `c-${n}`, name: `Collection ${String(n).padStart(2, '0')} ${'x'.repeat(100)}` }));
    const choices = ethscriptionSlugChoices(many, '');
    expect(choices).toHaveLength(25);
    expect(choices[0].value).toBe('c-0');
    expect(choices.every(choice => choice.name.length <= 100)).toBe(true);
  });
});
