// The /overview route: the overview tabs on their own, for a user who has the Overview permission but not the Dashboard. Everyone else sees these tabs on the Dashboard page.
import OverviewTabs from './OverviewTabs.jsx';

export default function OverviewPage() { return <OverviewTabs estate={null} />; }
