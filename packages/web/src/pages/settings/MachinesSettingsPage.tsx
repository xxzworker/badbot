import React from "react";
import { SettingsHeader } from "../../ui/index.js";
import { MachinesSection } from "./MachinesSection.js";

/** Dedicated settings tab for managing remote SSH machines used by bots. */
export const MachinesSettingsPage: React.FC = () => (
  <div className="settings-content">
    <SettingsHeader title="远程电脑" />
    <MachinesSection standalone />
  </div>
);
