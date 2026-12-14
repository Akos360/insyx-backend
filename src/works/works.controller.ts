import { Controller, Get, Param, Query, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import type { Response } from 'express';
import { WorksService } from './works.service';
import { WorksQueryDto } from './dto/works-query.dto';
import { ChartFilterDto, ScatterQueryDto } from './dto/chart-filter.dto';
import { AuthorsQueryDto } from './dto/authors-query.dto';
import { InstitutionsQueryDto } from './dto/institutions-query.dto';
import { MapQueryDto } from './dto/map-query.dto';
import { SearchQueryDto } from './dto/search-query.dto';
import { PaginationQueryDto } from './dto/pagination-query.dto';
import { WorksCacheInterceptor } from './works-cache.interceptor';
import { AuthGuard } from '../auth/auth.guard';
import { Public } from '../auth/public.decorator';

// Every route is a read-only GET, safe to cache; WorksCacheInterceptor excludes health and export.
@ApiTags('works (lakehouse)')
@Controller('works')
// Guards run before interceptors, so the response cache never serves an anonymous request.
@UseGuards(AuthGuard)
@UseInterceptors(WorksCacheInterceptor)
export class WorksController {
  constructor(private readonly works: WorksService) {}

  @Public() // Monitoring must work without a session.
  @Get('health')
  @ApiOperation({ summary: 'Check the Trino/Iceberg connection' })
  health() {
    return this.works.health();
  }

  @Get('summary')
  @ApiOperation({ summary: 'Row counts across the lakehouse tables' })
  summary() {
    return this.works.summary();
  }

  @Get()
  @ApiOperation({ summary: 'List works from the lakehouse, searched/filtered/paginated' })
  findAll(@Query() q: WorksQueryDto) {
    return this.works.findAll({
      search: q.search,
      year: q.year,
      yearFrom: q.yearFrom,
      yearTo: q.yearTo,
      domain: q.domain,
      field: q.field,
      is_oa: q.is_oa,
      scholarly: q.scholarly,
      limit: q.limit ?? 50,
      offset: q.offset ?? 0,
      sortBy: q.sortBy,
      sortDir: q.sortDir,
    });
  }

  @Get('fields')
  @ApiOperation({ summary: 'Distinct field values, for populating a filter dropdown' })
  fields() {
    return this.works.fields();
  }

  @Get('domains')
  @ApiOperation({ summary: 'Distinct domain values, for populating a filter dropdown' })
  domains() {
    return this.works.domains();
  }

  // Must come before the generic :id route below, or Nest matches "export" as a work id.
  @Get('export')
  @ApiOperation({ summary: 'Export the current filtered/sorted search as CSV' })
  async exportCsv(@Query() q: WorksQueryDto, @Res() res: Response) {
    const csv = await this.works.exportCsv({
      search: q.search,
      year: q.year,
      yearFrom: q.yearFrom,
      yearTo: q.yearTo,
      domain: q.domain,
      field: q.field,
      is_oa: q.is_oa,
      scholarly: q.scholarly,
      sortBy: q.sortBy,
      sortDir: q.sortDir,
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="insyx-works-export.csv"');
    res.send(csv);
  }

  @Get('stats/by-year')
  @ApiOperation({ summary: 'Paper and citation counts by publication year' })
  statsByYear(@Query() q: ChartFilterDto) {
    return this.works.statsByYear(q);
  }

  @Get('stats/by-field')
  @ApiOperation({ summary: 'Paper counts by field' })
  statsByField(@Query() q: ChartFilterDto) {
    return this.works.statsByField(q);
  }

  @Get('stats/by-type')
  @ApiOperation({ summary: 'Paper counts by publication type (article/dataset/preprint/...)' })
  statsByType(@Query() q: ChartFilterDto) {
    return this.works.statsByType(q);
  }

  @Get('stats/by-country')
  @ApiOperation({
    summary: "Paper counts and citations by the country of the papers' institutions",
  })
  statsByCountry(@Query() q: ChartFilterDto) {
    return this.works.statsByCountry(q);
  }

  @Get('stats/scatter')
  @ApiOperation({ summary: 'A random sample of works (year vs. citations) for the scatter chart' })
  scatterSample(@Query() q: ScatterQueryDto) {
    return this.works.scatterSample(q, q.limit);
  }

  @Get('stats/type-period')
  @ApiOperation({ summary: 'Paper counts by publication type and time period' })
  typePeriodStats(@Query() q: ChartFilterDto) {
    return this.works.typePeriodStats(q, q.periods);
  }

  @Get('stats/oa-ratio')
  oaRatio(@Query() q: ChartFilterDto) {
    return this.works.oaRatioByYear(q);
  }

  @Get('stats/apc')
  @ApiOperation({ summary: 'Average APC and open-access ratio by publisher' })
  apcByPublisher(@Query() q: ChartFilterDto) {
    return this.works.apcByPublisher(q);
  }

  @Get('stats/apc-citations')
  @ApiOperation({ summary: 'Mean and median citations per APC price band' })
  citationsByApcBand(@Query() q: ChartFilterDto) {
    return this.works.citationsByApcBand(q);
  }

  @Get('stats/topic-trends')
  @ApiOperation({ summary: "The largest primary topics' paper counts per year, with year totals" })
  topicTrends(@Query() q: ChartFilterDto) {
    return this.works.topicTrends(q);
  }

  @Get('stats/emerging-topics')
  @ApiOperation({ summary: 'Topics whose share of papers grew most in the last complete years' })
  emergingTopics(@Query() q: ChartFilterDto) {
    return this.works.emergingTopics(q);
  }

  // Must come before the generic :id route below, or Nest matches "authors" as a work id.
  @Get('authors')
  @ApiOperation({ summary: 'Search/list authors from the lakehouse, paginated' })
  searchAuthors(@Query() q: AuthorsQueryDto) {
    return this.works.searchAuthors({
      search: q.search,
      country: q.country,
      hasOrcid: q.hasOrcid,
      minWorks: q.minWorks,
      limit: q.limit ?? 50,
      offset: q.offset ?? 0,
      sortBy: q.sortBy,
      sortDir: q.sortDir,
    });
  }

  // Must come before authors/:authorId below, or Nest matches "countries" as an authorId.
  @Get('authors/countries')
  @ApiOperation({ summary: 'Distinct author country codes, for populating a filter dropdown' })
  authorCountries() {
    return this.works.authorCountries();
  }

  // Must come before authors/:authorId below, same reasoning as authors/countries.
  @Get('authors/export')
  @ApiOperation({ summary: 'Export the current filtered/sorted author search as CSV' })
  async exportAuthorsCsv(@Query() q: AuthorsQueryDto, @Res() res: Response) {
    const csv = await this.works.exportAuthorsCsv({
      search: q.search,
      country: q.country,
      hasOrcid: q.hasOrcid,
      minWorks: q.minWorks,
      sortBy: q.sortBy,
      sortDir: q.sortDir,
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="insyx-authors-export.csv"');
    res.send(csv);
  }

  @Get('authors/:authorId')
  @ApiOperation({ summary: 'Single author profile, with h-index and a page of their papers' })
  authorDetail(@Param('authorId') authorId: string, @Query() q: PaginationQueryDto) {
    return this.works.authorDetail(authorId, { limit: q.limit, offset: q.offset });
  }

  @Get('institutions/map')
  @ApiOperation({ summary: 'LOD-scored institution map features for the globe' })
  institutionsMap(@Query() q: MapQueryDto) {
    return this.works.institutionsMap({
      zoom: q.zoom ?? 0,
      minLng: q.minLng ?? -180,
      minLat: q.minLat ?? -90,
      maxLng: q.maxLng ?? 180,
      maxLat: q.maxLat ?? 90,
    });
  }

  @Get('collaborations/countries')
  @ApiOperation({ summary: 'Country pairs with co-authored papers (globe arcs), strongest first' })
  countryCollaborations(@Query() q: PaginationQueryDto) {
    return this.works.countryCollaborations(q.limit);
  }

  @Get('institutions/search')
  @ApiOperation({ summary: 'Quick institution name search, for the globe panel/search bar' })
  searchInstitutions(@Query() q: SearchQueryDto) {
    return this.works.searchInstitutions(q.q ?? '');
  }

  @Get('institutions/by-country')
  @ApiOperation({ summary: 'Total work count per country, for the 2D choropleth map' })
  institutionsByCountry() {
    return this.works.institutionsByCountry();
  }

  // Must come before the generic institutions/:id route below.
  @Get('institutions/export')
  @ApiOperation({ summary: 'Export the current filtered/sorted institution search as CSV' })
  async exportInstitutionsCsv(@Query() q: InstitutionsQueryDto, @Res() res: Response) {
    const csv = await this.works.exportInstitutionsCsv({
      search: q.search,
      country: q.country,
      minWorks: q.minWorks,
      sortBy: q.sortBy,
      sortDir: q.sortDir,
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="insyx-institutions-export.csv"');
    res.send(csv);
  }

  // Must come before the generic institutions/:id route below, or Nest matches "institutions" as an id.
  @Get('institutions')
  @ApiOperation({ summary: 'Search/list institutions from the lakehouse, paginated' })
  listInstitutions(@Query() q: InstitutionsQueryDto) {
    return this.works.listInstitutions({
      search: q.search,
      country: q.country,
      minWorks: q.minWorks,
      limit: q.limit ?? 50,
      offset: q.offset ?? 0,
      sortBy: q.sortBy,
      sortDir: q.sortDir,
    });
  }

  @Get('institutions/:id/collaborators')
  @ApiOperation({
    summary: 'Institutions that co-authored papers with this one, with map coordinates',
  })
  institutionCollaborators(@Param('id') id: string, @Query() q: PaginationQueryDto) {
    return this.works.institutionCollaborators(id, q.limit);
  }

  @Get('institutions/:id/works')
  @ApiOperation({ summary: "A page of an institution's works, most-cited first" })
  institutionWorks(@Param('id') id: string, @Query() q: PaginationQueryDto) {
    return this.works.institutionWorks(id, { limit: q.limit, offset: q.offset });
  }

  @Get('institutions/:id/authors')
  @ApiOperation({ summary: 'A page of authors affiliated with a given institution' })
  institutionAuthors(@Param('id') id: string, @Query() q: PaginationQueryDto) {
    return this.works.institutionAuthors(id, { limit: q.limit, offset: q.offset });
  }

  // Must come after the other institutions/* routes, or Nest matches "map"/"search" as :id.
  @Get('institutions/:id')
  @ApiOperation({ summary: 'Single institution detail' })
  getInstitution(@Param('id') id: string) {
    return this.works.getInstitution(id);
  }

  @Get(':id/institutions')
  @ApiOperation({ summary: 'Institutions affiliated with a work, including map coordinates' })
  workInstitutions(@Param('id') id: string) {
    return this.works.workInstitutions(id);
  }

  @Get(':id/co-authors')
  @ApiOperation({ summary: "A work's co-authors, for the paper detail page" })
  coAuthors(@Param('id') id: string) {
    return this.works.coAuthors(id);
  }

  @Get(':id/topics')
  @ApiOperation({ summary: "A work's topics/concepts, for the paper detail page" })
  workTopics(@Param('id') id: string) {
    return this.works.workTopics(id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Single work detail' })
  findOne(@Param('id') id: string) {
    return this.works.findOne(id);
  }
}
