// 共享类型定义 / Shared type definitions

// 条件配置的形状定义在条件构建器目录、由这里引用（而不是反过来）：那份形状是
// 构建器的领域知识，构建器是它唯一的生产者。
// The condition payload's shape lives in the builder's directory and is imported
// here (not the other way round): that shape is the builder's domain knowledge
// and the builder is its only producer.

// 按业务分成几个文件，外面照旧从这里取 / split by domain; importers keep using this module
export * from './types/user'
export * from './types/admin'
export * from './types/trade'
export * from './types/strategy'
export * from './types/content'
export * from './types/chart'
export * from './types/gamification'
export * from './types/competition'
export * from './types/email'
export * from './types/activity'
