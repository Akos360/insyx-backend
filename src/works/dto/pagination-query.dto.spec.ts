import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PaginationQueryDto } from './pagination-query.dto';

describe('PaginationQueryDto', () => {
  async function transformAndValidate(plain: Record<string, string>) {
    const dto = plainToInstance(PaginationQueryDto, plain);
    const errors = await validate(dto);
    return { dto, errors };
  }

  it('transforms string query params to real numbers', async () => {
    const { dto, errors } = await transformAndValidate({ limit: '25', offset: '50' });
    expect(errors).toHaveLength(0);
    expect(dto.limit).toBe(25);
    expect(dto.offset).toBe(50);
  });

  it('both are optional — omitted stays undefined, not an error', async () => {
    const { dto, errors } = await transformAndValidate({});
    expect(errors).toHaveLength(0);
    expect(dto.limit).toBeUndefined();
    expect(dto.offset).toBeUndefined();
  });

  it('rejects a limit above the 200 cap', async () => {
    const { errors } = await transformAndValidate({ limit: '201' });
    expect(errors).not.toHaveLength(0);
  });

  it('rejects a negative offset', async () => {
    const { errors } = await transformAndValidate({ offset: '-1' });
    expect(errors).not.toHaveLength(0);
  });
});
