#!/usr/bin/env python3
"""
Builds and Apple-signs Vantage-Health-Sync.shortcut (AEA1) for iPhone Apple Health Auto-Sync.
Fixes iOS 17/18+ HealthKit 'Authorization not determined' by:
1. Encoding sample Type enumerations with WFStringSubstitutableState so WFFindHealthSamplesAction
   registers WFHealthKitAccessResource and prompts for HealthKit read access on first interactive run.
2. Providing explicit bounded date filter values (Unit=4 for Today, Number=1/Unit=16 for Last 1 Day).
3. Guarding every Calculate Statistics action with Count -> If > 0 so empty early-morning categories
   never fail or emit NaN.
4. Accepting Server URL and Sync Token as Import Questions (no hardcoded example/cloud domain).
"""
import os
import plistlib
import subprocess
import tempfile
import uuid
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
OUT_PATH = REPO_ROOT / "apps" / "health-web" / "public" / "Vantage-Health-Sync.shortcut"


def var_ref(action_uuid: str, output_name: str) -> dict:
    return {
        "Value": {
            "attachmentsByRange": {
                "{0, 1}": {
                    "OutputName": output_name,
                    "OutputUUID": action_uuid,
                    "Type": "ActionOutput",
                }
            },
            "string": "\ufffc",
        },
        "WFSerializationType": "WFTextTokenString",
    }


def endpoint_url_token(server_uuid: str) -> dict:
    suffix = "/api/v1/connectors/apple-health/shortcut"
    return {
        "Value": {
            "attachmentsByRange": {
                "{0, 1}": {
                    "OutputName": "ServerURL",
                    "OutputUUID": server_uuid,
                    "Type": "ActionOutput",
                }
            },
            "string": f"\ufffc{suffix}",
        },
        "WFSerializationType": "WFTextTokenString",
    }


def bearer_header(token_uuid: str) -> dict:
    return {
        "Value": {
            "attachmentsByRange": {
                "{7, 1}": {
                    "OutputName": "Token",
                    "OutputUUID": token_uuid,
                    "Type": "ActionOutput",
                }
            },
            "string": "Bearer \ufffc",
        },
        "WFSerializationType": "WFTextTokenString",
    }


def dict_text_field(key: str, val_token: dict) -> dict:
    return {
        "WFItemType": 0,
        "WFKey": {"Value": {"string": key}, "WFSerializationType": "WFTextTokenString"},
        "WFValue": val_token,
    }


def dict_literal(key: str, val: str) -> dict:
    return {
        "WFItemType": 0,
        "WFKey": {"Value": {"string": key}, "WFSerializationType": "WFTextTokenString"},
        "WFValue": {"Value": {"string": val}, "WFSerializationType": "WFTextTokenString"},
    }


def health_find_and_guarded_stat(
    actions: list,
    sample_type: str,
    unit_str: str,
    stat_op: str,
    label: str,
    window_mode: str = "today",
) -> tuple[str, str]:
    find_uuid = str(uuid.uuid4()).upper()
    count_uuid = str(uuid.uuid4()).upper()
    group_id = str(uuid.uuid4()).upper()
    stat_uuid = str(uuid.uuid4()).upper()
    zero_uuid = str(uuid.uuid4()).upper()
    endif_uuid = str(uuid.uuid4()).upper()

    if window_mode == "last24h":
        date_filter = {
            "Operator": 1003,
            "Property": "Start Date",
            "Removable": True,
            "Values": {
                "Number": 1,
                "Unit": 16,
            },
        }
    else:
        date_filter = {
            "Operator": 1002,
            "Property": "Start Date",
            "Removable": True,
            "Values": {
                "Unit": 4,
            },
        }

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.filter.health.quantity",
            "WFWorkflowActionParameters": {
                "UUID": find_uuid,
                "CustomOutputName": f"{label} Samples",
                "WFHKSampleFilteringUnit": unit_str,
                "WFHKSampleFilteringGroupBy": "Day",
                "WFHKSampleFilteringFillMissing": False,
                "WFContentItemFilter": {
                    "WFSerializationType": "WFContentPredicateTableTemplate",
                    "Value": {
                        "WFActionParameterFilterPrefix": 1,
                        "WFContentPredicateBoundedDate": False,
                        "WFActionParameterFilterTemplates": [
                            {
                                "Operator": 4,
                                "Property": "Type",
                                "Removable": False,
                                "Values": {
                                    "Enumeration": {
                                        "Value": sample_type,
                                        "WFSerializationType": "WFStringSubstitutableState",
                                    }
                                },
                            },
                            date_filter,
                        ],
                    },
                },
            },
        }
    )

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.count",
            "WFWorkflowActionParameters": {
                "UUID": count_uuid,
                "CustomOutputName": f"{label} Count",
                "WFCountType": "Items",
                "Input": {
                    "Value": {
                        "OutputName": f"{label} Samples",
                        "OutputUUID": find_uuid,
                        "Type": "ActionOutput",
                    },
                    "WFSerializationType": "WFTextTokenAttachment",
                },
            },
        }
    )

    # If Count > 0 -> Calculate Statistics, Otherwise -> 0
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": group_id,
                "WFControlFlowMode": 0,
                "WFCondition": 2,  # Is Greater Than
                "WFNumberValue": "0",
                "WFConditionalActionString": "0",
                "WFInput": {
                    "Type": "Variable",
                    "Variable": {
                        "Value": {
                            "OutputName": f"{label} Count",
                            "OutputUUID": count_uuid,
                            "Type": "ActionOutput",
                        },
                        "WFSerializationType": "WFTextTokenAttachment",
                    },
                },
            },
        }
    )

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.statistics",
            "WFWorkflowActionParameters": {
                "UUID": stat_uuid,
                "CustomOutputName": f"{label} Stat",
                "WFStatisticsOperation": stat_op,
                "Input": {
                    "Value": {
                        "OutputName": f"{label} Samples",
                        "OutputUUID": find_uuid,
                        "Type": "ActionOutput",
                    },
                    "WFSerializationType": "WFTextTokenAttachment",
                },
            },
        }
    )

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": group_id,
                "WFControlFlowMode": 1,  # Otherwise
            },
        }
    )

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.number",
            "WFWorkflowActionParameters": {
                "UUID": zero_uuid,
                "WFNumberActionNumber": "0",
            },
        }
    )

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "UUID": endif_uuid,
                "CustomOutputName": label,
                "GroupingIdentifier": group_id,
                "WFControlFlowMode": 2,  # End If
            },
        }
    )
    return endif_uuid, label


def build_shortcut() -> dict:
    actions: list[dict] = []

    # 0. Setup question 1: Vantage Server URL (no trailing slash)
    server_uuid = str(uuid.uuid4()).upper()
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.gettext",
            "WFWorkflowActionParameters": {
                "UUID": server_uuid,
                "CustomOutputName": "ServerURL",
                "WFTextActionText": "",
            },
        }
    )

    # 1. Setup question 2: Vantage Bearer Token
    token_uuid = str(uuid.uuid4()).upper()
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.gettext",
            "WFWorkflowActionParameters": {
                "UUID": token_uuid,
                "CustomOutputName": "Token",
                "WFTextActionText": "",
            },
        }
    )

    # 2. Current Date -> YYYY-MM-DD and HH:mm
    now_uuid = str(uuid.uuid4()).upper()
    date_uuid = str(uuid.uuid4()).upper()
    time_uuid = str(uuid.uuid4()).upper()

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.date",
            "WFWorkflowActionParameters": {
                "UUID": now_uuid,
                "CustomOutputName": "Now",
                "WFDateActionMode": "Current Date",
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.format.date",
            "WFWorkflowActionParameters": {
                "UUID": date_uuid,
                "CustomOutputName": "TodayDate",
                "WFDateFormatStyle": "Custom",
                "WFDateFormat": "yyyy-MM-dd",
                "WFDate": {
                    "Value": {"OutputName": "Now", "OutputUUID": now_uuid, "Type": "ActionOutput"},
                    "WFSerializationType": "WFTextTokenAttachment",
                },
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.format.date",
            "WFWorkflowActionParameters": {
                "UUID": time_uuid,
                "CustomOutputName": "NowTime",
                "WFDateFormatStyle": "Custom",
                "WFDateFormat": "HH:mm",
                "WFDate": {
                    "Value": {"OutputName": "Now", "OutputUUID": now_uuid, "Type": "ActionOutput"},
                    "WFSerializationType": "WFTextTokenAttachment",
                },
            },
        }
    )

    # 3. Query Apple Watch & iPhone HealthKit metrics with guarded statistics
    metric_specs = [
        ("active_energy_burned", "Active Energy", "kcal", "Sum", "Active Energy", "today"),
        ("basal_energy_burned", "Resting Energy", "kcal", "Sum", "Resting Energy", "today"),
        ("step_count", "Steps", "count", "Sum", "Steps", "today"),
        ("workout_minutes", "Exercise Minutes", "min", "Sum", "Exercise Min", "today"),
        ("resting_heart_rate", "Resting Heart Rate", "count/min", "Average", "Resting HR", "last24h"),
        ("hrv_ms", "Heart Rate Variability", "ms", "Average", "HRV SDNN", "last24h"),
    ]
    metric_items = []
    for key, hk_type, unit_str, stat_op, label, window_mode in metric_specs:
        out_uuid, out_name = health_find_and_guarded_stat(
            actions, hk_type, unit_str, stat_op, label, window_mode
        )
        metric_items.append(dict_text_field(key, var_ref(out_uuid, out_name)))

    # 4. POST JSON payload to <ServerURL>/api/v1/connectors/apple-health/shortcut
    post_uuid = str(uuid.uuid4()).upper()
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.downloadurl",
            "WFWorkflowActionParameters": {
                "UUID": post_uuid,
                "CustomOutputName": "SyncResponse",
                "WFURL": endpoint_url_token(server_uuid),
                "WFHTTPMethod": "POST",
                "WFHTTPBodyType": "JSON",
                "ShowHeaders": True,
                "WFHTTPHeaders": {
                    "Value": {
                        "WFDictionaryFieldValueItems": [
                            dict_text_field("Authorization", bearer_header(token_uuid)),
                            dict_literal("Content-Type", "application/json"),
                        ]
                    },
                    "WFSerializationType": "WFDictionaryFieldValue",
                },
                "WFJSONValues": {
                    "Value": {
                        "WFDictionaryFieldValueItems": [
                            dict_text_field("onDate", var_ref(date_uuid, "TodayDate")),
                            dict_text_field("atTime", var_ref(time_uuid, "NowTime")),
                            dict_literal("timeZone", "Asia/Kolkata"),
                            {
                                "WFItemType": 1,
                                "WFKey": {"Value": {"string": "metrics"}, "WFSerializationType": "WFTextTokenString"},
                                "WFValue": {
                                    "Value": {"WFDictionaryFieldValueItems": metric_items},
                                    "WFSerializationType": "WFDictionaryFieldValue",
                                },
                            },
                        ]
                    },
                    "WFSerializationType": "WFDictionaryFieldValue",
                },
            },
        }
    )

    return {
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowClientVersion": "2605.0.5",
        "WFWorkflowIcon": {
            "WFWorkflowIconStartColor": 4282601983,
            "WFWorkflowIconGlyphNumber": 59771,
        },
        "WFWorkflowImportQuestions": [
            {
                "ActionIndex": 0,
                "Category": "Parameter",
                "DefaultValue": "",
                "ParameterKey": "WFTextActionText",
                "Text": "1/2 — Enter your Vantage Server URL (without trailing slash, e.g. https://your-vantage-host):",
            },
            {
                "ActionIndex": 1,
                "Category": "Parameter",
                "DefaultValue": "",
                "ParameterKey": "WFTextActionText",
                "Text": "2/2 — Paste your Vantage Apple Health Sync token:",
            },
        ],
        "WFWorkflowInputContentItemClasses": [],
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["NCWidget", "WatchKit"],
        "WFWorkflowHasShortcutInputVariables": False,
        "WFWorkflowActions": actions,
    }


def main() -> None:
    wf = build_shortcut()
    with tempfile.TemporaryDirectory() as td:
        unsigned = Path(td) / "Vantage-Health-Sync-unsigned.shortcut"
        unsigned.write_bytes(plistlib.dumps(wf, fmt=plistlib.FMT_BINARY))
        subprocess.run(
            ["/usr/bin/shortcuts", "sign", "--mode", "anyone", "--input", str(unsigned), "--output", str(OUT_PATH)],
            check=True,
        )
    os.chmod(OUT_PATH, 0o644)
    data = OUT_PATH.read_bytes()
    assert data[:4] == b"AEA1", f"Unexpected header: {data[:4]!r}"
    print(f"Built & Apple-signed {OUT_PATH.name}: {len(data)} bytes (magic={data[:4].decode()}, mode=0644)")


if __name__ == "__main__":
    main()
