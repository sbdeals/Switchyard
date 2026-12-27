import { PlatformPage } from "@/components/platform/PlatformPage";
import { BackupCenter } from "@/components/dr-backups/BackupCenter";

export const metadata = { title: "Backups and recovery | Switchyard" };

export default function BackupsPage() {
  return (
    <PlatformPage path="/backups">
      <BackupCenter />
    </PlatformPage>
  );
}
