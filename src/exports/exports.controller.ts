import { BadRequestException, Controller, Get, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { EXPORT_KINDS, ExportKind, ExportsService, toCsv } from './exports.service';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseDate(name: string, value?: string): string | undefined {
  if (value === undefined) return undefined;
  if (!DATE_RE.test(value) || Number.isNaN(Date.parse(value))) {
    throw new BadRequestException(`${name} must be a YYYY-MM-DD date`);
  }
  return value;
}

@ApiTags('exports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('exports')
export class ExportsController {
  constructor(private readonly exportsService: ExportsService) {}

  @ApiOperation({ summary: 'Download your financial records as CSV or JSON (#1008)' })
  @ApiQuery({ name: 'kind', enum: EXPORT_KINDS, required: false })
  @ApiQuery({ name: 'format', enum: ['csv', 'json'], required: false })
  @ApiQuery({ name: 'from', required: false, example: '2026-01-01' })
  @ApiQuery({ name: 'to', required: false, example: '2026-12-31' })
  @Get('financial')
  async financial(
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) res: Response,
    @Query('kind') kindParam?: string,
    @Query('format') format?: string,
    @Query('from') fromParam?: string,
    @Query('to') toParam?: string,
  ) {
    const kind = (kindParam ?? 'payments') as ExportKind;
    if (!EXPORT_KINDS.includes(kind)) {
      throw new BadRequestException(`kind must be one of ${EXPORT_KINDS.join(', ')}`);
    }
    if (format !== undefined && format !== 'csv' && format !== 'json') {
      throw new BadRequestException('format must be csv or json');
    }
    const from = parseDate('from', fromParam);
    const to = parseDate('to', toParam);
    const rows = await this.exportsService.export(kind, user.userId, from, to);

    if (format === 'json') return rows;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${kind}.csv"`);
    return toCsv(kind, rows);
  }
}
