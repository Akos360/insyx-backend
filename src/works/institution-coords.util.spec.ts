import {
  coordsOf,
  idsToFetch,
  isOpenAlexInstitutionId,
  shortOpenAlexId,
  sortedCoords,
  toImporterJson,
} from './institution-coords.util';

describe('institution-coords', () => {
  it('accepts only OpenAlex-style institution ids', () => {
    expect(isOpenAlexInstitutionId('I201799495')).toBe(true);
    expect(isOpenAlexInstitutionId('2')).toBe(false);
    expect(isOpenAlexInstitutionId('FRI3131550300')).toBe(false);
  });

  it('fetches only new, valid, unique ids (known-missing nulls are not refetched)', () => {
    expect(idsToFetch(['I1', 'I2', 'I2', 'I3', 'junk'], { I1: [1, 2], I3: null })).toEqual(['I2']);
  });

  it('reads coordinates from the OpenAlex geo object and rejects missing or out-of-range ones', () => {
    expect(coordsOf({ geo: { latitude: 39.9, longitude: 32.8 } })).toEqual([39.9, 32.8]);
    expect(coordsOf({ geo: null })).toBeNull();
    expect(coordsOf({ geo: { latitude: 95, longitude: 10 } })).toBeNull();
    expect(coordsOf({ geo: { latitude: 10, longitude: null } })).toBeNull();
  });

  it('shortens OpenAlex URLs to bare ids', () => {
    expect(shortOpenAlexId('https://openalex.org/I123')).toBe('I123');
    expect(shortOpenAlexId('I123')).toBe('I123');
  });

  it('writes the importer format without institutions that have no location', () => {
    expect(toImporterJson({ I1: [1, 2], I2: null })).toEqual([
      { institution_id: 'I1', latitude: 1, longitude: 2 },
    ]);
  });

  it('sorts keys for stable diffs', () => {
    expect(Object.keys(sortedCoords({ I2: null, I1: [0, 0] }))).toEqual(['I1', 'I2']);
  });
});
