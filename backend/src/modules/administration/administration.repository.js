const Role = require('./role.model');
const Permission = require('./permission.model');
const RolePermission = require('./role-permission.model');
const Department = require('./department.model');
const Setting = require('./setting.model');

// ── Role & Permission Queries ────────────────────────────────────────────────────

const findRoleByName = (name) => Role.findOne({ name });
const findRoleById = (id) => Role.findById(id);
const listRoles = () => Role.find().lean();
const createRole = (data) => Role.create(data);

const findPermissionByCode = (code) => Permission.findOne({ code });
const listPermissions = () => Permission.find().lean();
const createPermission = (data) => Permission.create(data);
const findPermissionsByIds = (ids) => Permission.find({ _id: { $in: ids } }).lean();

const getPermissionsForRole = async (roleId) => {
  const rps = await RolePermission.find({ roleId }).populate('permissionId').lean();
  return rps.map((rp) => rp.permissionId);
};

const assignPermissionsToRole = async (roleId, permissionIds) => {
  const ops = permissionIds.map((pid) => ({
    updateOne: {
      filter: { roleId, permissionId: pid },
      update: { roleId, permissionId: pid },
      upsert: true,
    },
  }));
  return RolePermission.bulkWrite(ops);
};

const getPermissionCodesForRole = async (roleId) => {
  const perms = await getPermissionsForRole(roleId);
  return perms.map((p) => p.code);
};

// ── Department Queries ───────────────────────────────────────────────────────────

const normalizeDepartment = (dept) => {
  if (!dept) return dept;
  const plain = typeof dept.toObject === 'function' ? dept.toObject() : { ...dept };
  if (plain._id) plain._id = String(plain._id);
  if (plain.headOfDepartment && typeof plain.headOfDepartment === 'object' && plain.headOfDepartment._id) {
    plain.headOfDepartment = {
      ...plain.headOfDepartment,
      _id: String(plain.headOfDepartment._id),
    };
  } else if (plain.headOfDepartment) {
    plain.headOfDepartment = String(plain.headOfDepartment);
  }
  return plain;
};

const findDepartmentById = async (id) => {
  const dept = await Department.findById(id).populate('headOfDepartment', 'fullName employeeId position').lean();
  return normalizeDepartment(dept);
};

const findDepartmentByName = (name) => Department.findOne({ name }).lean();

const findDepartmentByCode = (code) => Department.findOne({ code: code.toUpperCase() }).lean();

/** Active departments only (operational listing). */
const listDepartments = async () => {
  const depts = await Department.find({ status: 'Active' })
    .populate('headOfDepartment', 'fullName employeeId position')
    .lean();
  return depts.map(normalizeDepartment);
};

/** All departments including inactive — for admin management. */
const listAllDepartments = async () => {
  const depts = await Department.find({})
    .populate('headOfDepartment', 'fullName employeeId position')
    .lean();
  return depts.map(normalizeDepartment);
};

const createDepartment = async (data) => {
  const created = await Department.create(data);
  return normalizeDepartment(created);
};

const updateDepartment = async (id, data) => {
  const updated = await Department.findByIdAndUpdate(id, data, { returnDocument: 'after', runValidators: true })
    .populate('headOfDepartment', 'fullName employeeId position')
    .lean();
  return normalizeDepartment(updated);
};

/** Soft-delete: marks department Inactive. Never hard-deletes. */
const softDeleteDepartment = async (id) => {
  const updated = await Department.findByIdAndUpdate(id, { status: 'Inactive' }, { returnDocument: 'after' }).lean();
  return normalizeDepartment(updated);
};

// ── Settings Queries ─────────────────────────────────────────────────────────────

const getSetting = (key) => Setting.findOne({ key }).lean();
const updateSetting = (key, value) =>
  Setting.findOneAndUpdate({ key }, { value }, { returnDocument: 'after', upsert: true }).lean();

module.exports = {
  // Role & Permission
  findRoleByName, findRoleById, listRoles, createRole,
  findPermissionByCode, listPermissions, createPermission, findPermissionsByIds,
  getPermissionsForRole, assignPermissionsToRole, getPermissionCodesForRole,
  // Department
  findDepartmentById, findDepartmentByName, findDepartmentByCode,
  listDepartments, listAllDepartments,
  createDepartment, updateDepartment, softDeleteDepartment,
  // Settings
  getSetting, updateSetting,
};

