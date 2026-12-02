# ability-growth-system 数据库 ER 图

> 由 `migrations/*.sql` 自动提取生成，共 33 张业务表。

```mermaid
erDiagram
  abilities {
    TEXT workspace
  }
  assignmentProgress {
    TEXT workspace
  }
  assignments {
    TEXT workspace
  }
  auth_attempts {
    INTEGER id
    TEXT client_key
    INTEGER succeeded
    TEXT created_at
  }
  careerAssessments {
    TEXT workspace
  }
  careerObservationPoints {
    TEXT workspace
  }
  careerReports {
    TEXT workspace
  }
  careerRetestReflections {
    TEXT workspace
  }
  collaborationEvents {
    TEXT workspace
  }
  corrections {
    TEXT workspace
  }
  customTools {
    TEXT workspace
  }
  exams {
    TEXT workspace
  }
  gaps {
    TEXT workspace
  }
  interviewRecords {
    TEXT workspace
  }
  labelStats {
    TEXT workspace
    TEXT id
    TEXT updated_at
    TEXT data
  }
  pdcaArtifacts {
    TEXT workspace
  }
  pdcaProblems {
    TEXT workspace
  }
  registrations {
    TEXT workspace
  }
  reviews {
    TEXT workspace
  }
  sessions {
    TEXT id
    TEXT user_id
    TEXT token_hash
    TEXT expires_at
    TEXT created_at
  }
  spacedReviews {
    TEXT workspace
  }
  stagePlans {
    TEXT workspace
  }
  store_deletions {
    TEXT workspace
    TEXT store
    TEXT id
    TEXT deleted_at
  }
  strategies {
    TEXT workspace
  }
  students {
    TEXT workspace
  }
  subjectiveAnswers {
    TEXT workspace
  }
  sync_backups {
    TEXT id
    TEXT account_id
    TEXT created_at
    TEXT data
  }
  tasks {
    TEXT workspace
  }
  templates {
    TEXT workspace
  }
  trainings {
    TEXT workspace
  }
  users {
    TEXT id
    TEXT username
    TEXT username_normalized
    TEXT password_hash
    TEXT created_at
    TEXT last_login_at
  }
  vetoOverrides {
    TEXT workspace
  }
  weeklyChecklists {
    TEXT workspace
  }
  users ||--o{ sessions : "user_id"
```

## 表清单

| 表 | 字段数 | 来源迁移 |
|---|---|---|
| `abilities` | 1 | 0001_init.sql |
| `assignmentProgress` | 1 | 0001_init.sql |
| `assignments` | 1 | 0001_init.sql |
| `auth_attempts` | 4 | 0002_auth.sql |
| `careerAssessments` | 1 | 0001_init.sql |
| `careerObservationPoints` | 1 | 0001_init.sql |
| `careerReports` | 1 | 0001_init.sql |
| `careerRetestReflections` | 1 | 0001_init.sql |
| `collaborationEvents` | 1 | 0001_init.sql |
| `corrections` | 1 | 0001_init.sql |
| `customTools` | 1 | 0001_init.sql |
| `exams` | 1 | 0001_init.sql |
| `gaps` | 1 | 0001_init.sql |
| `interviewRecords` | 1 | 0001_init.sql |
| `labelStats` | 4 | 0003_labelStats.sql |
| `pdcaArtifacts` | 1 | 0001_init.sql |
| `pdcaProblems` | 1 | 0001_init.sql |
| `registrations` | 1 | 0001_init.sql |
| `reviews` | 1 | 0001_init.sql |
| `sessions` | 5 | 0002_auth.sql |
| `spacedReviews` | 1 | 0001_init.sql |
| `stagePlans` | 1 | 0001_init.sql |
| `store_deletions` | 4 | 0009_store_deletions.sql |
| `strategies` | 1 | 0001_init.sql |
| `students` | 1 | 0001_init.sql |
| `subjectiveAnswers` | 1 | 0001_init.sql |
| `sync_backups` | 4 | 0001_init.sql |
| `tasks` | 1 | 0001_init.sql |
| `templates` | 1 | 0001_init.sql |
| `trainings` | 1 | 0001_init.sql |
| `users` | 6 | 0002_auth.sql |
| `vetoOverrides` | 1 | 0001_init.sql |
| `weeklyChecklists` | 1 | 0001_init.sql |
