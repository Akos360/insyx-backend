import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthorsQueryDto } from './authors-query.dto';

// Same regression this repo already guards for is_oa elsewhere: enableImplicitConversion
// made Boolean("false") true, so ?hasOrcid=false would otherwise behave like ?hasOrcid=true.
describe('AuthorsQueryDto', () => {
  async function transformAndValidate(plain: Record<string, string>) {
    const dto = plainToInstance(AuthorsQueryDto, plain);
    const errors = await validate(dto);
    return { dto, errors };
  }

  it('hasOrcid=false transforms to boolean false, not true', async () => {
    const { dto, errors } = await transformAndValidate({ hasOrcid: 'false' });
    expect(errors).toHaveLength(0);
    expect(dto.hasOrcid).toBe(false);
  });

  it('hasOrcid=true transforms to boolean true', async () => {
    const { dto, errors } = await transformAndValidate({ hasOrcid: 'true' });
    expect(errors).toHaveLength(0);
    expect(dto.hasOrcid).toBe(true);
  });

  it('omitted hasOrcid stays undefined (no filter applied)', async () => {
    const { dto, errors } = await transformAndValidate({});
    expect(errors).toHaveLength(0);
    expect(dto.hasOrcid).toBeUndefined();
  });

  it('minWorks transforms the string query param to a real number', async () => {
    const { dto, errors } = await transformAndValidate({ minWorks: '5' });
    expect(errors).toHaveLength(0);
    expect(dto.minWorks).toBe(5);
  });

  it('rejects a negative minWorks', async () => {
    const { errors } = await transformAndValidate({ minWorks: '-1' });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('accepts a multi-column sortBy/sortDir, including the new country and hIndex keys', async () => {
    const { errors } = await transformAndValidate({
      sortBy: 'country,hIndex,worksCount',
      sortDir: 'asc,desc,desc',
    });
    expect(errors).toHaveLength(0);
  });

  it('rejects an unrecognized sort key', async () => {
    const { errors } = await transformAndValidate({ sortBy: 'nope' });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects more than 4 sort keys', async () => {
    const { errors } = await transformAndValidate({
      sortBy: 'country,hIndex,worksCount,citedByCount,displayName',
    });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('accepts the largest page size (1,000)', async () => {
    const { dto, errors } = await transformAndValidate({ limit: '1000' });
    expect(errors).toHaveLength(0);
    expect(dto.limit).toBe(1000);
  });

  it('rejects a limit above the 1,000 cap', async () => {
    const { errors } = await transformAndValidate({ limit: '1001' });
    expect(errors.length).toBeGreaterThan(0);
  });
});
