interface StatusTextProps {
  status: string;
}

export function StatusText({ status }: StatusTextProps) {
  let colorClass = 'text-[#475569]';
  switch (status) {
    case 'Issued':
    case 'Received':
    case 'Active':
    case 'Approved':
      colorClass = 'text-[#15803D]';
      break;
    case 'Pending Approval':
    case 'Pending Receipt':
      colorClass = 'text-[#B45309]';
      break;
    case 'Rejected':
    case 'Inactive':
      colorClass = 'text-[#B91C1C]';
      break;
    default:
      colorClass = 'text-[#475569]';
  }

  return (
    <span className={`whitespace-nowrap text-xs font-semibold ${colorClass}`}>
      {status}
    </span>
  );
}
