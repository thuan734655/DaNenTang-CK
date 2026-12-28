import { Products } from './products'
import type { ComponentType } from 'react'
import { BookOpenCheck, Database, LayoutDashboard, Package, PackageCheck, ScrollText, Shield, Users, type LucideIcon } from 'lucide-react'
import type { AdminMeResponse } from './api'
import { AuditLog, Overview } from './pages'
import { DatasetPage } from './DatasetPage'
import { KnowledgePage } from './KnowledgePage'
import { ReleasesPage } from './ReleasesPage'
import { StaffRolesPage } from './features/users/StaffRolesPage'
import { UsersPage } from './features/users/UsersPage'

export interface Feature {
  path: string
  label: string
  icon: LucideIcon
  roles?: string[]
  Page: ComponentType<{ me: AdminMeResponse }>
}

export const features: Feature[] = [
  { path: '/', label: 'Tổng quan', icon: LayoutDashboard, Page: Overview },
  { path: '/products', label: 'Sản phẩm', icon: Package, roles: ['catalog_editor', 'catalog_reviewer', 'system_admin'], Page: Products },
  {
    path: '/users',
    label: 'Tài khoản & Thiết bị',
    icon: Users,
    roles: ['account_operator', 'system_admin'],
    Page: UsersPage,
  },
  {
    path: '/roles',
    label: 'Vai trò nhân viên',
    icon: Shield,
    roles: ['system_admin'],
    Page: StaffRolesPage,
  },
  {
    path: '/datasets',
    label: 'Dataset bệnh lý',
    icon: Database,
    roles: ['system_admin', 'dataset_editor', 'knowledge_reviewer', 'clinical_reviewer', 'release_publisher'],
    Page: DatasetPage,
  },
  {
    path: '/knowledge',
    label: 'Duyệt & rút tri thức',
    icon: BookOpenCheck,
    roles: ['system_admin', 'dataset_editor', 'knowledge_reviewer', 'clinical_reviewer', 'release_publisher'],
    Page: KnowledgePage,
  },
  {
    path: '/releases',
    label: 'Phát hành gói',
    icon: PackageCheck,
    roles: ['system_admin', 'release_publisher', 'knowledge_reviewer', 'clinical_reviewer'],
    Page: ReleasesPage,
  },
  {
    path: '/audit',
    label: 'Nhật ký quản trị',
    icon: ScrollText,
    roles: ['auditor', 'system_admin'],
    Page: AuditLog,
  },
]
