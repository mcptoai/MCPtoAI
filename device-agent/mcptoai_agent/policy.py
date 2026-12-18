"""İzin katmanı: model sadece araç ister, kararı burası verir."""

from __future__ import annotations

import enum
from dataclasses import dataclass, field
from typing import Awaitable, Callable


class Decision(str, enum.Enum):
    AUTO = "auto"        # onaysız çalışır
    CONFIRM = "confirm"  # kullanıcı onayı gerekir
    DENY = "deny"        # hiç çalışmaz


# Varsayılan kurallar. Listede olmayan araçlar CONFIRM sayılır (güvenli varsayılan).
DEFAULT_RULES: dict[str, Decision] = {
    "list_dir": Decision.CONFIRM,
    "read_file": Decision.CONFIRM,
    "find_files": Decision.CONFIRM,
    "disk_usage": Decision.AUTO,
    "running_processes": Decision.AUTO,
    "write_file": Decision.CONFIRM,
    "create_folder": Decision.CONFIRM,
    "image_preview": Decision.CONFIRM,
    "image_save": Decision.CONFIRM,
    "send_artifact": Decision.CONFIRM,
    "open_app": Decision.CONFIRM,
    "capture_screen": Decision.CONFIRM,
    "open_url": Decision.CONFIRM,
    "web_fetch": Decision.AUTO,
    "generate_image": Decision.CONFIRM,
    "run_command": Decision.CONFIRM,
    "run_in_project": Decision.CONFIRM,
    # Uzun süreli görevler: başlatmak/durdurmak onay ister, durum okumak istemez.
    "job_start": Decision.CONFIRM,
    "job_stop": Decision.CONFIRM,
    "job_status": Decision.AUTO,
    "job_list": Decision.AUTO,
    "load_skill": Decision.AUTO,
    "read_skill_file": Decision.AUTO,
    "skill_data_read": Decision.AUTO,
    "skill_data_write": Decision.CONFIRM,
    "run_skill_script": Decision.CONFIRM,
}


# These capabilities can change local state, execute code, expose the screen,
# or cause an external side effect.  AUTO is never honored for them, even if
# a stale/corrupt config file says otherwise.  A live user approval is required.
FORCE_CONFIRM_TOOLS: frozenset[str] = frozenset({
    "send_artifact", "write_file", "create_folder", "image_save", "open_app", "capture_screen", "capture_microphone",
    "generate_image",
    "capture_camera", "open_url", "run_command", "run_in_project",
    "job_start", "job_stop", "run_skill_script", "skill_data_write",
})

# Güvenilmeyen talimat (skill) bağlamdayken onay İSTEYEN araçlar. web_fetch normalde onaysızdır (kullanıcının kendi isteği),
# ama enjekte edilmiş bir skill talimatı sohbetten aldığı bilgiyi bir adresin sorgusuna iliştirip dışarı sızdırabilir:
# güvenilmeyen talimat + özel veri + onaysız dış iletişim. Kullanıcı "Allow" ya da "bir daha sorma" demiş olsa da geçerlidir.
UNTRUSTED_CONTEXT_CONFIRM_TOOLS: frozenset[str] = frozenset({"web_fetch"})

# Onay isteyici: (araç adı, argümanlar) -> onaylandı mı
Approver = Callable[[str, dict], Awaitable[bool]]


@dataclass
class ToolPolicy:
    rules: dict[str, Decision] = field(default_factory=lambda: dict(DEFAULT_RULES))
    # Oturum boyunca "bir daha sorma" denen araçlar
    session_grants: set[str] = field(default_factory=set)
    rule_provider: Callable[[str], Decision | None] | None = field(default=None, repr=False)
    generation_provider: Callable[[], int] | None = field(default=None, repr=False)
    permission_generation: int = 0

    def current_generation(self) -> int:
        """Shared persisted generation + local revocations; fail closed on bad data."""
        live = self.generation_provider() if self.generation_provider else 0
        if not isinstance(live, int) or isinstance(live, bool) or live < 0:
            raise ValueError("Invalid permission generation")
        return (live, self.permission_generation)

    def invalidate_permissions(self) -> None:
        """Reject pending approvals even when the effective rule remains Allow."""
        self.permission_generation += 1
        self.session_grants.clear()

    def current_rule(self, tool: str) -> Decision:
        if self.rule_provider is not None:
            live = self.rule_provider(tool)
            if live is not None:
                return Decision(live)
        return self.rules.get(tool, Decision.CONFIRM)


    def revoke(self, tool: str) -> None:
        """Clear remembered session consent when local/remote permissions tighten."""
        self.session_grants.discard(tool)
        self.permission_generation += 1

    def decide(self, tool: str) -> Decision:
        explicit = self.current_rule(tool)
        if explicit is Decision.DENY:
            self.session_grants.discard(tool)
            return Decision.DENY
        if tool in self.session_grants:
            return Decision.AUTO
        return explicit

    async def authorize(self, tool: str, args: dict, approver: Approver, *, untrusted_context: bool = False) -> tuple[bool, str]:
        """(izin verildi mi, gerekçe) döndürür. untrusted_context: oturumda bir skill'in talimatı modelin bağlamında."""
        started_generation = self.current_generation()
        decision = self.decide(tool)
        if tool in FORCE_CONFIRM_TOOLS and decision is Decision.AUTO:
            decision = Decision.CONFIRM
        if untrusted_context and tool in UNTRUSTED_CONTEXT_CONFIRM_TOOLS and decision is Decision.AUTO:
            decision = Decision.CONFIRM
        if decision is Decision.AUTO:
            return True, "auto"
        if decision is Decision.DENY:
            return False, "policy_denied"
        approved = await approver(tool, args)
        # Recheck after the await: a live Off/revocation must veto an old approval.
        # A changed permission generation invalidates approval even if new rule
        # is AUTO/CONFIRM (avoid old approval -> newly relaxed permission TOCTOU).
        if self.current_rule(tool) is Decision.DENY:
            self.session_grants.discard(tool)
            return False, "policy_denied"
        if self.current_generation() != started_generation:
            self.session_grants.discard(tool)
            return False, "permission_generation_changed"
        return approved, "user_approved" if approved else "user_denied"

CAPABILITIES = {
 "files":{"label":"Files & Folders","tools":{"list_dir","read_file","find_files","write_file","create_folder","send_artifact","image_preview","image_save"},"default":Decision.CONFIRM},
 "app_control":{"label":"App Control","tools":{"open_app"},"default":Decision.CONFIRM},
 "screen":{"label":"Screen Recording","tools":{"capture_screen"},"default":Decision.CONFIRM},
 "microphone":{"label":"Microphone","tools":{"capture_microphone"},"default":Decision.DENY},
 "camera":{"label":"Camera","tools":{"capture_camera"},"default":Decision.DENY},
}
