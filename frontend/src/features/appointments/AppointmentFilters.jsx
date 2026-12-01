import React, { useState, useEffect } from 'react';
import { Md3Select, Md3DatePicker, Md3Button } from '../../components/md3/Md3FormComponents';
import { Icon } from '../../components/md3/Md3Widgets';
import { formatDoctorName, extractEntityId } from '../../utils/patientFormatters';
import { appointmentAPI } from '../../services/appointmentAPI';
import api from '../../services/api';
import './AppointmentDashboard.css';

/**
 * AppointmentFilters — Operational filter toolbar for Receptionist Dashboard.
 */
export const AppointmentFilters = ({
  filters,
  onFilterChange,
  onReset,
  onRefresh,
  onBookAppointment,
  loading = false,
}) => {
  const [departments, setDepartments] = useState([]);
  const [doctors, setDoctors] = useState([]);

  const selectedDeptId = extractEntityId(filters.departmentId);
  const selectedDocId = extractEntityId(filters.doctorId);

  // Load active clinical departments
  useEffect(() => {
    let cancelled = false;
    api
      .get('/departments')
      .then((res) => {
        if (!cancelled) {
          const list = Array.isArray(res.data?.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
          const clinical = list.filter(
            (d) => d.status === 'Active' && (d.type === 'CLINICAL' || d.type === 'CLINICAL/DIAGNOSTIC' || (!d.type && d.code !== 'ADM'))
          );
          setDepartments(clinical.length > 0 ? clinical : list.filter((d) => d.status === 'Active'));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.error('Failed to load filter departments:', err);
          setDepartments([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Load doctors filtered by selected department
  useEffect(() => {
    let cancelled = false;
    const params = selectedDeptId ? { departmentId: selectedDeptId } : {};
    appointmentAPI
      .getDoctors(params)
      .then((res) => {
        if (!cancelled) {
          const list = Array.isArray(res.data?.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
          setDoctors(list);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.error('Failed to load filter doctors:', err);
          setDoctors([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedDeptId]);

  const departmentOptions = [
    { value: '', label: 'All Departments' },
    ...departments.map((d) => ({ value: extractEntityId(d), label: `${d.name} (${d.code || 'GEN'})` })),
  ];

  const doctorOptions = [
    { value: '', label: 'All Doctors' },
    ...doctors.map((doc) => ({
      value: extractEntityId(doc),
      label: `${formatDoctorName(doc.fullName)} (${doc.primarySpecialization || doc.position || 'General'})`,
    })),
  ];

  const statusOptions = [
    { value: '', label: 'All Statuses' },
    { value: 'SCHEDULED', label: 'Scheduled' },
    { value: 'CHECKED_IN', label: 'Checked In' },
    { value: 'COMPLETED', label: 'Completed' },
    { value: 'CANCELLED', label: 'Cancelled' },
    { value: 'MISSED', label: 'Missed' },
  ];

  const typeOptions = [
    { value: '', label: 'All Types' },
    { value: 'SCHEDULED', label: 'Scheduled' },
    { value: 'WALK_IN', label: 'Walk-in' },
    { value: 'FOLLOW_UP', label: 'Follow-up' },
  ];

  return (
    <div className="appt-filters-toolbar">
      <div className="appt-filters-grid">
        {/* Date Selector */}
        <div className="appt-filter-item">
          <label className="appt-filter-label">Date</label>
          <Md3DatePicker
            id="appt-filter-date"
            value={filters.date || ''}
            onChange={(e) => onFilterChange('date', e.target.value)}
          />
        </div>

        {/* Department Filter */}
        <div className="appt-filter-item">
          <label className="appt-filter-label">Department</label>
          <Md3Select
            id="appt-filter-dept"
            value={selectedDeptId}
            options={departmentOptions}
            onChange={(e) => onFilterChange('departmentId', extractEntityId(e.target.value))}
          />
        </div>

        {/* Doctor Filter */}
        <div className="appt-filter-item">
          <label className="appt-filter-label">Doctor</label>
          <Md3Select
            id="appt-filter-doctor"
            value={selectedDocId}
            options={doctorOptions}
            onChange={(e) => onFilterChange('doctorId', extractEntityId(e.target.value))}
          />
        </div>

        {/* Status Filter */}
        <div className="appt-filter-item">
          <label className="appt-filter-label">Status</label>
          <Md3Select
            id="appt-filter-status"
            value={filters.status || ''}
            options={statusOptions}
            onChange={(e) => onFilterChange('status', e.target.value)}
          />
        </div>

        {/* Type Filter */}
        <div className="appt-filter-item">
          <label className="appt-filter-label">Type</label>
          <Md3Select
            id="appt-filter-type"
            value={filters.appointmentType || ''}
            options={typeOptions}
            onChange={(e) => onFilterChange('appointmentType', e.target.value)}
          />
        </div>
      </div>

      {/* Action Buttons — Pushed to Right End with Minimal Sizing */}
      <div className="appt-filters-actions">
        <Md3Button 
          variant="outlined" 
          onClick={onReset} 
          className="appt-filter-btn appt-filter-btn--reset"
        >
          <Icon.X />
          <span>Reset</span>
        </Md3Button>
        <Md3Button
          variant="tonal"
          onClick={onRefresh}
          loading={loading}
          className="appt-filter-btn appt-filter-btn--refresh"
        >
          <Icon.Refresh />
          <span>Refresh</span>
        </Md3Button>
        {onBookAppointment && (
          <Md3Button
            variant="filled"
            onClick={onBookAppointment}
            className="appt-filter-btn appt-filter-btn--primary"
          >
            <Icon.Plus />
            <span>Book Appointment</span>
          </Md3Button>
        )}
      </div>
    </div>
  );
};

export default AppointmentFilters;
