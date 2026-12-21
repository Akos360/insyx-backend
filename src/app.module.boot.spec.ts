import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { WorksController } from './works/works.controller';
import { WorksModule } from './works/works.module';
import { AuthModule } from './auth/auth.module';
import { TrinoService } from './database/trino.service';
import { User } from './users/user.entity';
import { Research } from './research/research.entity';
import { ConfigModule } from '@nestjs/config';

// Catches module wiring mistakes that unit tests (which hand-build their
// dependencies) miss — e.g. a guard whose JwtService isn't visible in the
// module that uses it, which only failed at container start.
describe('module wiring', () => {
  it('builds the works and auth modules together', async () => {
    process.env.JWT_SECRET ??= 'test-secret';
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        AuthModule,
        WorksModule,
      ],
    })
      .overrideProvider(TrinoService)
      .useValue({ query: jest.fn().mockResolvedValue([]), health: jest.fn() })
      .overrideProvider(getRepositoryToken(User))
      .useValue({})
      .overrideProvider(getRepositoryToken(Research))
      .useValue({})
      .compile();
    expect(moduleRef.get(WorksController)).toBeDefined();
    await moduleRef.close();
  });
});
