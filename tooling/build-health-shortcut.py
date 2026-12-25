#!/usr/bin/env python3
"""
Builds and Apple-signs Vantage-Health-Sync.shortcut and Vantage-Quick-Capture.shortcut (AEA1)
for iPhone Apple Health Auto-Sync, GPS Family Location Sharing, Two-Way Native Lock-Screen
Notifications/Reminders, and Zero-Tap UPI/SMS Quick-Capture Automations.

Fixes iOS 17/18+ HealthKit 'Authorization not determined' by:
1. Encoding sample Type enumerations with WFStringSubstitutableState so WFFindHealthSamplesAction
   registers WFHealthKitAccessResource and prompts for HealthKit read access on first interactive run.
2. Providing explicit bounded date filter values (Unit=4 for Today, Number=1/Unit=16 for Last 1 Day).
3. Guarding every Calculate Statistics action with Count -> If > 0 so empty early-morning categories
   never fail or emit NaN.
4. Accepting Server URL, Sync Token, and GPS toggle as Import Questions (no hardcoded domain).
5. Supporting optional GPS Location Sending (Get Current Location -> Latitude,Longitude) and
   displaying Vantage's response (Readiness Score, synced place, due reminders, sprint cue) as a
   native iOS Lock-Screen Notification.
"""
import os
import plistlib
import subprocess
import tempfile
import uuid
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
HEALTH_OUT_PATH = REPO_ROOT / "apps" / "health-web" / "public" / "Vantage-Health-Sync.shortcut"
CAPTURE_OUT_PATH = REPO_ROOT / "apps" / "health-web" / "public" / "Vantage-Quick-Capture.shortcut"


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


def attachment_ref(action_uuid: str, output_name: str) -> dict:
    return {
        "Value": {
            "OutputName": output_name,
            "OutputUUID": action_uuid,
            "Type": "ActionOutput",
        },
        "WFSerializationType": "WFTextTokenAttachment",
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


def append_response_notification_actions(actions: list[dict], post_uuid: str) -> None:
    has_notif_uuid = str(uuid.uuid4()).upper()
    notif_num_uuid = str(uuid.uuid4()).upper()
    notif_title_uuid = str(uuid.uuid4()).upper()
    notif_body_uuid = str(uuid.uuid4()).upper()
    notif_group = str(uuid.uuid4()).upper()
    show_notif_uuid = str(uuid.uuid4()).upper()
    notif_endif_uuid = str(uuid.uuid4()).upper()

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getvalueforkey",
            "WFWorkflowActionParameters": {
                "UUID": has_notif_uuid,
                "CustomOutputName": "HasNotifRaw",
                "WFGetDictionaryValueType": "Value",
                "WFDictionaryKey": "hasNotification",
                "WFInput": attachment_ref(post_uuid, "SyncResponse"),
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.detect.number",
            "WFWorkflowActionParameters": {
                "UUID": notif_num_uuid,
                "CustomOutputName": "HasNotif",
                "WFInput": attachment_ref(has_notif_uuid, "HasNotifRaw"),
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getvalueforkey",
            "WFWorkflowActionParameters": {
                "UUID": notif_title_uuid,
                "CustomOutputName": "NotifTitle",
                "WFGetDictionaryValueType": "Value",
                "WFDictionaryKey": "notificationTitle",
                "WFInput": attachment_ref(post_uuid, "SyncResponse"),
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getvalueforkey",
            "WFWorkflowActionParameters": {
                "UUID": notif_body_uuid,
                "CustomOutputName": "NotifBody",
                "WFGetDictionaryValueType": "Value",
                "WFDictionaryKey": "notificationBody",
                "WFInput": attachment_ref(post_uuid, "SyncResponse"),
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": notif_group,
                "WFControlFlowMode": 0,
                "WFCondition": 2,  # Is Greater Than
                "WFNumberValue": "0",
                "WFConditionalActionString": "0",
                "WFInput": {
                    "Type": "Variable",
                    "Variable": attachment_ref(notif_num_uuid, "HasNotif"),
                },
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.notification",
            "WFWorkflowActionParameters": {
                "UUID": show_notif_uuid,
                "WFNotificationActionTitle": var_ref(notif_title_uuid, "NotifTitle"),
                "WFNotificationActionBody": var_ref(notif_body_uuid, "NotifBody"),
                "WFNotificationActionSound": True,
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "UUID": notif_endif_uuid,
                "GroupingIdentifier": notif_group,
                "WFControlFlowMode": 2,  # End If
            },
        }
    )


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
                "Input": attachment_ref(find_uuid, f"{label} Samples"),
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
                    "Variable": attachment_ref(count_uuid, f"{label} Count"),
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
                "Input": attachment_ref(find_uuid, f"{label} Samples"),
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


def build_health_shortcut() -> dict:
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

    # 2. Setup question 3: Enable GPS Location Sync (1 = Yes, 0 = Health Only)
    gps_opt_uuid = str(uuid.uuid4()).upper()
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.number",
            "WFWorkflowActionParameters": {
                "UUID": gps_opt_uuid,
                "CustomOutputName": "EnableGPS",
                "WFNumberActionNumber": "1",
            },
        }
    )

    # 3. Current Date -> YYYY-MM-DD and HH:mm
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
                "WFDate": attachment_ref(now_uuid, "Now"),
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
                "WFDate": attachment_ref(now_uuid, "Now"),
            },
        }
    )

    # 4. Query Apple Watch & iPhone HealthKit metrics with guarded statistics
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

    # 5. Optional GPS Location Sending (If EnableGPS > 0 -> Get Current Location -> "lat,lon")
    gps_group = str(uuid.uuid4()).upper()
    loc_uuid = str(uuid.uuid4()).upper()
    lat_uuid = str(uuid.uuid4()).upper()
    lon_uuid = str(uuid.uuid4()).upper()
    coords_text_uuid = str(uuid.uuid4()).upper()
    empty_coords_uuid = str(uuid.uuid4()).upper()
    gps_endif_uuid = str(uuid.uuid4()).upper()

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": gps_group,
                "WFControlFlowMode": 0,
                "WFCondition": 2,  # Is Greater Than
                "WFNumberValue": "0",
                "WFConditionalActionString": "0",
                "WFInput": {
                    "Type": "Variable",
                    "Variable": attachment_ref(gps_opt_uuid, "EnableGPS"),
                },
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.getcurrentlocation",
            "WFWorkflowActionParameters": {
                "UUID": loc_uuid,
                "CustomOutputName": "Current Location",
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.properties.locations",
            "WFWorkflowActionParameters": {
                "UUID": lat_uuid,
                "CustomOutputName": "GPSLat",
                "WFContentItemPropertyName": "Latitude",
                "WFInput": attachment_ref(loc_uuid, "Current Location"),
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.properties.locations",
            "WFWorkflowActionParameters": {
                "UUID": lon_uuid,
                "CustomOutputName": "GPSLon",
                "WFContentItemPropertyName": "Longitude",
                "WFInput": attachment_ref(loc_uuid, "Current Location"),
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.gettext",
            "WFWorkflowActionParameters": {
                "UUID": coords_text_uuid,
                "WFTextActionText": {
                    "Value": {
                        "attachmentsByRange": {
                            "{0, 1}": {
                                "OutputName": "GPSLat",
                                "OutputUUID": lat_uuid,
                                "Type": "ActionOutput",
                            },
                            "{2, 1}": {
                                "OutputName": "GPSLon",
                                "OutputUUID": lon_uuid,
                                "Type": "ActionOutput",
                            },
                        },
                        "string": "\ufffc,\ufffc",
                    },
                    "WFSerializationType": "WFTextTokenString",
                },
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": gps_group,
                "WFControlFlowMode": 1,  # Otherwise
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.gettext",
            "WFWorkflowActionParameters": {
                "UUID": empty_coords_uuid,
                "WFTextActionText": "",
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "UUID": gps_endif_uuid,
                "CustomOutputName": "GPSCoords",
                "GroupingIdentifier": gps_group,
                "WFControlFlowMode": 2,  # End If
            },
        }
    )

    # 6. POST JSON payload to <ServerURL>/api/v1/connectors/apple-health/shortcut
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
                            dict_literal("triggerContext", "shortcut_sync"),
                            dict_text_field("coordinates", var_ref(gps_endif_uuid, "GPSCoords")),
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

    # 7. Two-way native iPhone Lock-Screen Notification (Readiness Score + Location + Due Reminders)
    append_response_notification_actions(actions, post_uuid)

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
                "Text": "1/3 — Paste your Vantage Server URL (from /ios in Telegram, no trailing slash):",
            },
            {
                "ActionIndex": 1,
                "Category": "Parameter",
                "DefaultValue": "",
                "ParameterKey": "WFTextActionText",
                "Text": "2/3 — Paste your Vantage Sync Token (from /ios in Telegram):",
            },
            {
                "ActionIndex": 2,
                "Category": "Parameter",
                "DefaultValue": "1",
                "ParameterKey": "WFNumberActionNumber",
                "Text": "3/3 — Enable GPS Location Sync for Family Sharing? (1 = Yes, 0 = Health Only):",
            },
        ],
        "WFWorkflowInputContentItemClasses": [],
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["NCWidget", "WatchKit"],
        "WFWorkflowHasShortcutInputVariables": False,
        "WFWorkflowActions": actions,
    }


def build_quick_capture_shortcut() -> dict:
    actions: list[dict] = []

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

    # Check if triggered by an iOS Message / Transaction automation with Shortcut Input
    ext_input_attachment = {
        "Value": {"Type": "ExtensionInput"},
        "WFSerializationType": "WFTextTokenAttachment",
    }
    ext_input_text = {
        "Value": {
            "attachmentsByRange": {"{0, 1}": {"Type": "ExtensionInput"}},
            "string": "\ufffc",
        },
        "WFSerializationType": "WFTextTokenString",
    }

    len_uuid = str(uuid.uuid4()).upper()
    input_group = str(uuid.uuid4()).upper()
    pass_text_uuid = str(uuid.uuid4()).upper()
    ask_uuid = str(uuid.uuid4()).upper()
    input_endif_uuid = str(uuid.uuid4()).upper()

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.count",
            "WFWorkflowActionParameters": {
                "UUID": len_uuid,
                "CustomOutputName": "InputChars",
                "WFCountType": "Characters",
                "Input": ext_input_attachment,
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": input_group,
                "WFControlFlowMode": 0,
                "WFCondition": 2,
                "WFNumberValue": "0",
                "WFConditionalActionString": "0",
                "WFInput": {
                    "Type": "Variable",
                    "Variable": attachment_ref(len_uuid, "InputChars"),
                },
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.gettext",
            "WFWorkflowActionParameters": {
                "UUID": pass_text_uuid,
                "WFTextActionText": ext_input_text,
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": input_group,
                "WFControlFlowMode": 1,
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.ask",
            "WFWorkflowActionParameters": {
                "UUID": ask_uuid,
                "WFInputType": "Text",
                "WFAskActionPrompt": "Enter UPI/bank transaction or quick entry (e.g. Paid Rs 240 to Swiggy):",
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "UUID": input_endif_uuid,
                "CustomOutputName": "CapturedText",
                "GroupingIdentifier": input_group,
                "WFControlFlowMode": 2,
            },
        }
    )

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
                            dict_literal("timeZone", "Asia/Kolkata"),
                            dict_literal("triggerContext", "quick_capture"),
                            dict_text_field("capturedText", var_ref(input_endif_uuid, "CapturedText")),
                        ]
                    },
                    "WFSerializationType": "WFDictionaryFieldValue",
                },
            },
        }
    )

    append_response_notification_actions(actions, post_uuid)

    return {
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowClientVersion": "2605.0.5",
        "WFWorkflowIcon": {
            "WFWorkflowIconStartColor": 946986751,
            "WFWorkflowIconGlyphNumber": 59722,
        },
        "WFWorkflowImportQuestions": [
            {
                "ActionIndex": 0,
                "Category": "Parameter",
                "DefaultValue": "",
                "ParameterKey": "WFTextActionText",
                "Text": "1/2 — Paste your Vantage Server URL (from /ios in Telegram, no trailing slash):",
            },
            {
                "ActionIndex": 1,
                "Category": "Parameter",
                "DefaultValue": "",
                "ParameterKey": "WFTextActionText",
                "Text": "2/2 — Paste your Vantage Sync Token (from /ios in Telegram):",
            },
        ],
        "WFWorkflowInputContentItemClasses": ["WFStringContentItem"],
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["NCWidget", "ActionExtension", "WatchKit"],
        "WFWorkflowHasShortcutInputVariables": True,
        "WFWorkflowActions": actions,
    }


def sign_and_write(wf: dict, out_path: Path) -> None:
    with tempfile.TemporaryDirectory() as td:
        unsigned = Path(td) / f"{out_path.stem}-unsigned.shortcut"
        unsigned.write_bytes(plistlib.dumps(wf, fmt=plistlib.FMT_BINARY))
        subprocess.run(
            ["/usr/bin/shortcuts", "sign", "--mode", "anyone", "--input", str(unsigned), "--output", str(out_path)],
            check=True,
        )
    os.chmod(out_path, 0o644)
    data = out_path.read_bytes()
    assert data[:4] == b"AEA1", f"Unexpected header for {out_path.name}: {data[:4]!r}"
    print(f"Built & Apple-signed {out_path.name}: {len(data)} bytes (magic={data[:4].decode()}, mode=0644)")


def main() -> None:
    sign_and_write(build_health_shortcut(), HEALTH_OUT_PATH)
    sign_and_write(build_quick_capture_shortcut(), CAPTURE_OUT_PATH)


if __name__ == "__main__":
    main()
