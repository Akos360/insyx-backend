import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ChartFilterDto } from './chart-filter.dto';

describe('ChartFilterDto — periods', () => {
  async function transformAndValidate(plain: Record<string, string>) {
    const dto = plainToInstance(ChartFilterDto, plain);
    const errors = await validate(dto);
    return { dto, errors };
  }

  it('accepts the default-shaped 3-period string', async () => {
    const { errors } = await transformAndValidate({ periods: '2012-2015,2016-2019,2020-2023' });
    expect(errors).toHaveLength(0);
  });

  it('accepts a single period', async () => {
    const { errors } = await transformAndValidate({ periods: '2000-2010' });
    expect(errors).toHaveLength(0);
  });

  it('accepts the maximum of 12 periods', async () => {
    const periods = Array.from({ length: 12 }, (_, i) => `${1900 + i}-${1901 + i}`).join(',');
    const { errors } = await transformAndValidate({ periods });
    expect(errors).toHaveLength(0);
  });

  it('omitted periods stays undefined (service falls back to its default)', async () => {
    const { dto, errors } = await transformAndValidate({});
    expect(errors).toHaveLength(0);
    expect(dto.periods).toBeUndefined();
  });

  it('rejects a 13th period (shape only — count cap lives on the DTO regex)', async () => {
    const periods = Array.from({ length: 13 }, (_, i) => `${1900 + i}-${1901 + i}`).join(',');
    const { errors } = await transformAndValidate({ periods });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a SQL-injection-shaped payload', async () => {
    const { errors } = await transformAndValidate({ periods: `2012-2015' OR '1'='1` });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a non-numeric year', async () => {
    const { errors } = await transformAndValidate({ periods: 'abcd-2015' });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a missing dash separator', async () => {
    const { errors } = await transformAndValidate({ periods: '20122015' });
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('ChartFilterDto — scholarly', () => {
  it.each([
    ['true', true],
    ['false', false],
  ])('scholarly=%s becomes %s (not Boolean("false") === true)', async (raw, expected) => {
    const dto = plainToInstance(ChartFilterDto, { scholarly: raw });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.scholarly).toBe(expected);
  });
});
