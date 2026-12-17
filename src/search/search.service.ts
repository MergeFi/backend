import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Bounty, Issue, Repository as Repo } from '../common/entities';

export const SEARCH_MAX_LIMIT = 50;

/** Escapes LIKE wildcards so user input matches literally (#1010). */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

@Injectable()
export class SearchService {
  constructor(
    @InjectRepository(Bounty) private readonly bountyRepo: Repository<Bounty>,
    @InjectRepository(Issue) private readonly issueRepo: Repository<Issue>,
    @InjectRepository(Repo) private readonly repoRepo: Repository<Repo>,
  ) {}

  /**
   * Case-insensitive substring search over bounty and issue titles and
   * repository names. Private repositories are never returned.
   */
  async search(query: string, limit: number) {
    const pattern = `%${escapeLike(query)}%`;
    const take = Math.min(Math.max(limit, 1), SEARCH_MAX_LIMIT);

    const [bounties, issues, repositories] = await Promise.all([
      this.bountyRepo
        .createQueryBuilder('bounty')
        .innerJoinAndSelect('bounty.issue', 'issue')
        .innerJoinAndSelect('issue.repository', 'repo')
        .where("issue.title ILIKE :pattern ESCAPE '\\'", { pattern })
        .andWhere('repo.private = false')
        .orderBy('bounty.createdAt', 'DESC')
        .take(take)
        .getMany(),
      this.issueRepo
        .createQueryBuilder('issue')
        .innerJoinAndSelect('issue.repository', 'repo')
        .where("issue.title ILIKE :pattern ESCAPE '\\'", { pattern })
        .andWhere('repo.private = false')
        .orderBy('issue.updatedAt', 'DESC')
        .take(take)
        .getMany(),
      this.repoRepo
        .createQueryBuilder('repo')
        .where(
          "(repo.fullName ILIKE :pattern ESCAPE '\\' OR repo.name ILIKE :pattern ESCAPE '\\')",
          { pattern },
        )
        .andWhere('repo.private = false')
        .orderBy('repo.fullName', 'ASC')
        .take(take)
        .getMany(),
    ]);

    return {
      query,
      bounties: bounties.map((b) => ({
        id: b.id,
        status: b.status,
        amount: b.amount,
        asset: b.asset,
        issueTitle: b.issue.title,
        issueUrl: b.issue.githubUrl,
        repositoryFullName: b.issue.repository.fullName,
      })),
      issues: issues.map((i) => ({
        id: i.id,
        number: i.number,
        title: i.title,
        state: i.state,
        githubUrl: i.githubUrl,
        repositoryFullName: i.repository.fullName,
      })),
      repositories: repositories.map((r) => ({
        id: r.id,
        fullName: r.fullName,
        description: r.description,
        primaryLanguage: r.primaryLanguage,
      })),
    };
  }
}
