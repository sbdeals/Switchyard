import { motion } from "framer-motion";
import { glide } from "@/lib/motion";

export function TabIndicator({ group }: { group: string }) {
  return (
    <motion.span
      aria-hidden="true"
      layoutId={`${group}-indicator`}
      transition={glide}
      className="pointer-events-none absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-brand"
    />
  );
}
